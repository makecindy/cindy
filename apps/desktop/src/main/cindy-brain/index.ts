import { desktopTaskWriter } from '../maker-ipc/pluginTaskWriterCore.js';
import { onceWebContentsEvent, onWebContentsEvent, subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { stopRuntimeForUpdate, trackUpdateRelease } from './pluginUpdateRecoveryCore.js';
import { PluginLifecycleInvalidated, PluginRetirement } from './pluginRetirement.js';
import { clearPluginImPairingCandidates } from '../im/shared/pluginImPairingCandidates.js';
import { relocatePluginImBindings, revokeUninstalledPluginImBindings } from '../im/shared/pluginImConnectionStoreCore.js';
import { registerEmbeddedGhostSessionFocus } from './sessionFocusIpc.js';
import { isHostClientMode } from '../host-client-mode.js';
import {
  assertEmbeddedPluginPipeOwner,
  embeddedPluginRuntimeBlockedReason,
} from './pluginPipeOwnershipCore.js';
import { notifyHostRosterChanged } from './hostRosterNotifications.js';
import { confirmInWindow } from '../mainConfirmation.js';
import { readArchiveStatusForTask } from './taskArchiveStatusCore.js';
import type { TaskArchiveSnapshot } from '@cindy/maker-shared/ghost-card-task-archive';
import { resolveDefaultInstallSubject } from '../plugin-market/defaultInstallSubject.js';
import { assertConfirmedGhostUninstallOwner, readConfirmedGhostUninstall } from './confirmedGhostUninstall.js';
import type { ConfirmedGhostUninstall } from '../../shared/ghost.js';
import { readGithubAppToken } from '../git-context/githubAppAuthorization.desktop.js';
import { createDesktopRuntimePluginHost } from './runtimePluginHost.desktop.js';
import { setRuntimePluginDefaultsFrom } from './runtimePluginHostCore.js';
import { callEvaluate, readEvaluationImageFile } from '../cindy-evaluate/runtime.js';
import { setPluginEnabled } from './pluginEnableService.js';
import { relocateCompanionPayloadPlugins, warmRuntimePluginSettings } from '../maker-host/runtime-plugin-settings.js';
import { getCachedPluginHarnessModels } from '../maker-host/pluginEngineModelCache.js';
import type { AgentDeps } from '@cindy/maker-core';
import { createGhostExecutionPipe as createSlotExecutionPipe } from './executionPipe.js';
import { GhostChangeChecksSlot } from './changeChecksSlot.js';
import { hasConversationChanges, readTaskArchiveHumanRevision } from '../localDb/historyChangeCheck.js';
import { createPluginFileAccess } from '../mcp-apps/pluginFileAccess.js';
import { ownsPersonalBuildMonitor } from '../personalBuildMonitor.js';
import { importPickedFiles } from './pickedFiles.js';
import { readBoundedHandleRange } from '../utils/readBoundedFile.js';
import { mediaTypeForLibraryPath } from './runtime/ghostFiles.js';
import { GHOST_UI_PROMPTS_CHANGED, pluginUiPromptDeclined, pluginUiPromptSuppressed, deferPluginUiPrompt, declinePluginUiPrompt } from './pluginUiPreferences.js';
import { ghostPermissionItems, isByokAcpBridgeManifest } from '../../shared/ghost.js';
import { refreshPluginApps, listPluginHostUi, readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import { configurePluginSettings } from '../app-settings/plugins.js';
import { notifyAppSettingsChanged } from '../app-settings/changes.js';
import { isGhostHostUiSettingValue, type PluginUsageOperationFact, type PluginUsageSource } from '@cindy/plugin-protocol';
import { hasActivePluginAppInstance, revokePluginAppServers, stopPluginAppInstance } from '../mcp-apps/runtime.js';
import { nativePluginUi, publishPluginUiControl } from '../mcp-apps/nativeRuntime.js';
import { releasePluginUiRegions } from '../mcp-apps/visibility.js';
import { releasePluginAppearance } from '../mcp-apps/appearance.js';
import { checkGhostSecret } from './runtime/ghostSecretCheck.js';
import { PluginDeviceSync, supportsPluginAutomationHost, type AutomationHostSelectionChoice } from './deviceSyncSlot.js';
import { executePluginSettings, type AgentPluginOperation } from './agentPluginManagement.js';
import { bindAgentPluginUninstall, createAgentPluginUninstallPreparer } from './agentPluginUninstall.js';
import { pluginAutomationHostKey } from '../../shared/pluginIdentity.js';
import { pluginAutomationAccount, type AutomationHostChoice } from '../device-link/pluginAutomationHost.desktop.js';
import { deviceSyncKeyStore } from '../device-sync-keys/keyStore.js';
import { RemotePluginPreferences } from './remotePluginPreferences.js';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop.js';
import { isSharedTaskPeer, isProviderSharePeer } from '@cindy/device-link';
import { RemotePluginManagement, type RemotePluginManagementDeps } from './remotePluginManagement.js';
import { projectPluginWorkdir, resolvePluginWorkdir } from './remotePluginProjects.js';
import { takePeerAttachment } from '../device-link/peerAttachmentStore.js';
import { parsePeerAttachmentRef } from '@cindy/device-link';
import { capturePluginOauthPeer } from '../plugin-oauth/runtime.js';
import { projectPluginPublishingSource, projectPluginInstallationSource, projectPluginDefaultSidebarPlacement, projectPluginOrganizationAdopted } from './pluginPublishingSource.js';
import { readMobilePreview } from './mobilePreview.js';
import { createMailReader, mailReaderRemoteProvider } from './mailReader.js';
import { resolveForgeInstallTarget, resolveLegacyForgeUpdateTarget, ghostInstallTargetContext } from './ghostInstallTarget.js';
import { assertRemoteBotInvocationAllowed } from '../device-link/remoteBotSessionBoundary.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { MobileTaskSettings } from './mobileTaskSettings.js';
import { MobilePluginPages } from './mobilePageService.js';
import { listMobilePageFiles, readMobilePageChunk } from './mobilePageAssets.js';
import { invokeGhostMobileRelay, fetchGhostMobilePage, fetchGhostSettings } from './runtime/electronSandboxAdapter.js';
import { remoteResourceRegistry } from '../device-link/remoteResourceRegistry.js';
import { REMOTE_RESOURCE_CHANGED_CHANNEL, PLUGIN_COLLECTION, type PluginPagePoll } from '@cindy/device-link';
import { tapWindowBroadcast, getSafeDataOwnerPushStamp, captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';
import {
  GhostPanelGuestRegistry,
  registerGhostPanelGuestRegistryIpc,
  type GhostPanelGuestWebContentsLike,
} from './ghostPanelGuestRegistry.js';

let mobilePluginPages: MobilePluginPages | null = null;
let remotePluginManagement: RemotePluginManagement | null = null;
export const remotePluginSettings = {
  bind: (action: import('@cindy/device-link').PluginOauthAction) => mobilePluginPages?.settingsBinding(action) ?? null,
  bindAuthorization: (action: import('@cindy/device-link').PluginOauthAction) => mobilePluginPages?.settingsAuthorizationBinding(action) ?? null,
  runAuthorization: (action: import('@cindy/device-link').PluginOauthAction) => mobilePluginPages?.runSettingsAuthorization(action) ?? false,
  request: (peer: string, request: import('@cindy/device-link').PluginSettingsRequest) =>
    mobilePluginPages?.settingsRequest(peer, request) ?? Promise.reject(new Error('PLUGIN_PAGE_UNAVAILABLE')),
};
interface RemotePluginManagementServices {
  isRelayOnline(): boolean;
  market: NonNullable<RemotePluginManagementDeps['market']>;
  installShare: NonNullable<RemotePluginManagementDeps['installShare']>;
  listProjects(): Promise<Array<{ path: string; exists: boolean }>>;
  sidebar: { read(id: string): boolean; write(id: string, visible: boolean, assertCurrent: () => void): Promise<void> };
}
let remotePluginManagementServices: RemotePluginManagementServices | null = null;
export function setRemotePluginManagementServices(services: RemotePluginManagementServices): void {
  remotePluginManagementServices = services;
}
function requireRemotePluginManagementServices(): RemotePluginManagementServices {
  if (!remotePluginManagementServices) throwIpcError('PRECONDITION_FAILED', 'Remote plugin management unavailable');
  return remotePluginManagementServices!;
}
export async function showMobilePluginTaskPermission(pluginId: string, pageId: string, presentation: {
  title: string; message: string; detail: string; allow: string; cancel: string;
}): Promise<boolean> {
  const ghost = findGhostForPhysicalStoragePart(pluginId);
  if (!mobilePluginPages || !ghost?.enabled) return false;
  return mobilePluginPages.confirm(pageId, {
    ghostId: pluginId, ghostName: ghost.manifest.name, iconDataUrl: ghost.iconDataUrl,
    body: [presentation.title, presentation.message, presentation.detail].filter(Boolean).join('\n\n'),
    confirmText: presentation.allow, cancelText: presentation.cancel, danger: false,
  });
}

export function presentMobilePluginTask(pluginId: string, pageId: string, taskId: string): boolean {
  const ghost = findGhostForPhysicalStoragePart(pluginId);
  if (!mobilePluginPages || !ghost?.enabled) return false;
  return mobilePluginPages.present(pageId, pluginId, { kind: 'task', taskId });
}

function notifyMobilePluginsChanged(): void {
  mobilePluginPages?.invalidate();
  remotePluginManagement?.invalidate();
  tapWindowBroadcast(REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: PLUGIN_COLLECTION }, getSafeDataOwnerPushStamp());
}

async function resolveMobilePluginMedia(instanceId: string, url: string, current: () => boolean) {
  const ghost = findGhostForPhysicalStoragePart(instanceId);
  if (!ghost?.enabled) return null;
  const result = await getGhostPreviewGate().request({ ghostId: ghost.manifest.id, instanceId, url, isPanelFocused: current });
  if (!result.ok || !current()) return null;
  const file = result.src.split('/').pop();
  return file && /^[a-f0-9]{64}\.[a-z0-9]+$/.test(file) ? { path: `/media/${file}`, mediaKind: result.kind } : null;
}
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from '../maker-host/model-visibility-mirror.js';
import { makerStartupGate } from '../maker-host/startup-gate.js';
import {
  createGhostAgentModelsCache,
  projectGhostAgentModels,
  projectGhostModelGroups,
  withGhostModelDescriptions,
  type GhostAgentLocationsReadResult,
} from './ghostAgentModels.js';
import { createGhostModelPreferencesProvider } from './ghostModelPreferences.js';
import { applyHostModelFavorite, readHostModelPreferences } from '../maker-ipc/modelFavoritesSync.js';
import { modelDescriptionKey } from '../../shared/modelDescriptionKey.js';
import {
  GhostModelPicker,
  chooseModelPickerWindow,
  readPluginModelRouteCatalog,
  getPluginModelPickerAgents,
  getPluginModelPickerPluginEngines,
  isPluginEngineModelRouteAvailable,
  isPluginModelPickerRouteAvailable,
  isPluginRouteHarnessInstalled,
  type RemotePluginRouteAgentStatus,
} from './ghostModelPicker.js';
import type { PluginEngineView } from '../../shared/pluginEngines.js';
import { createGhostNewTaskRouter } from './ghostNewTaskRouteCore.js';
import { installGhostPageModelPicker } from './ghostPageModelPicker.js';
import {
  listDecisionPickerLocalModels,
  listDecisionPickerRemoteModels,
} from '../cindy-evaluate/decisionPickerModels.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { readModelGroupsConfig } from '../model-groups/store.js';
import { localRouteCandidatesInPickOrder } from '../utility-model/auxiliaryRouteRefs.js';
import { PluginDownloadSlot } from './downloadSlot.js';
import { createDownloader } from '../downloader/index.js';
import { handlePluginTaskRequest, type PluginTaskHandler } from './taskSlot.js';
import { PluginTargetSlot, type PluginTargetAdapter } from './pluginTargetSlot.js';
import { handlePluginObserveRequest, type PluginObserveAdapter } from './pluginObserveSlot.js';
import { createCompanionWatchHub, handlePluginCompanionRequest, type CompanionWatchHub, type PluginCompanionAdapter } from './pluginCompanionSlot.js';
import { ensurePluginTaskApproval, hasPluginCompanionsApproval, hasPluginTaskApproval, hasPluginTargetApproval, hasPluginDelegationApproval, hasPluginObserveApproval, hasPluginHostToolGroupApproval, pluginCapabilityApproval, PluginTaskApprovalGate, type PluginTaskCapability } from './taskCapability.js';
import {
  registerGhostCardRemoteProvider,
  persistGhostCardWithRemoteChange,
  findGhostForRemotePluginIdentity,
  notifyGhostCardRemoteChanged,
} from './cardRemoteResource.js';
import { CardActionPendingTracker } from './cardActionPending.js';
import { GHOST_CARD_ACTION_ACK_TYPE } from '@cindy/maker-shared/ghost-card-action';
import {
  openDeviceAuthorizationCard,
  openPluginAuthorizationCard,
} from '../plugin-oauth/deviceCard.js';
import { t as authorizationText } from '../i18n.desktop.js';
import { getBotAuthorizationService } from '../maker-ipc/botAuthorizationService.js';
import { isResidentBrowserGhost, spawnResidentGhost } from './residentGhost.js';
import { GhostIdleReaper } from './ghostIdleReaper.js';
import { PluginHostToolPollGuard } from './hostToolPollGuard.js';
import { handleRoutineRequest } from './routineSlot.js';
import {
  forgetPluginEventStatus,
  onSubscribedEventPluginsChanged,
  onPluginEventSubscriptionsChanged,
  pluginEventSourceStatus,
  setPluginRuntimeProbe,
  subscribedEventPluginIds,
} from '../scheduler-host/webhook/pluginEvents.js';
import { setGitlabPluginTokenResolver } from '../git-context/gitlabTokenChain.js';
import { glabCliTokenSource } from '../git-context/glabCliTokenSource.js';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  safeStorage,
  session as electronSession,
  shell,
  webContents as electronWebContents,
  type Session,
  type WebContents,
} from 'electron';
import { capturePluginInteraction, createCardReplyOwnership, currentPendingSnapshot, currentPluginMedia, recordCurrentViewActivation, confirmPluginInteraction, pingPluginLogic, currentPluginInteractionGuard, runImmediatePluginInteraction, dispatchPluginPipe, isCurrentPluginInteraction, requireCurrentPluginInteraction, runPluginInteraction } from './pluginInteractionCommandsCore.js';
import { createPluginWindowReplies, resolvePluginWindowReply } from './pluginWindowRepliesCore.js';
import { captureLibraryRelocationReceipt, confirmLibraryDelete, captureLibrarySelection, finishLibraryRelocation, legacyLibraryReattachSelection, refreshPluginLibraryGrant, withCapturedLibraryLock, type LibraryGrantWriter } from './pluginLibraryCommandsCore.js';
import type { IpcMainInvokeEvent } from 'electron';
import { onAppSessionInvalidated } from '../appSessionState.js';
import { GHOST_FORM_TIMEOUT_MS } from '../../shared/ghostForm.js';
import { GHOST_CONFIRM_TIMEOUT_MS } from '../../shared/ghost.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { GhostInstallConsentFacts } from '../../shared/ghostInstallConsent.js';

const cardTarget = new AsyncLocalStorage<{ check?: () => void }>();
const windowReplies = createPluginWindowReplies();
const documentGenerations = new WeakMap<WebContents, { value: number }>();
let interactionGeneration = 0;
let observingInteractionOwner = false;
function pluginDocument(sender: WebContents) {
  let generation = documentGenerations.get(sender);
  if (!generation) {
    generation = { value: 0 };
    documentGenerations.set(sender, generation);
    const document = generation;
    onWebContentsEvent(sender, 'render-process-gone', () => { document.value++; });
    onWebContentsEvent(sender, 'did-start-navigation', (details, _url, same, main) => {
      if ((details.isMainFrame ?? main) && !(details.isSameDocument ?? same)) document.value++;
    });
  }
  return generation.value;
}

function captureInteraction(sender: WebContents, instance?: string) {
  if (!observingInteractionOwner) {
    onAppSessionInvalidated(() => { interactionGeneration++; });
    observingInteractionOwner = true;
  }
  const document = pluginDocument(sender);
  captureGhostMutationOwner();
  const target = instance && ghostInstallMutationTargetFor(instance);
  return capturePluginInteraction({
    owner: activeOwnerScopeKey, profileHoldGeneration: () => interactionGeneration,
    assertWritable: () => { captureGhostMutationOwner(); },
  }, () => {
    if (sender.isDestroyed() || pluginDocument(sender) !== document ||
        (instance && ghostInstallMutationTargetFor(instance) !== target))
      throwIpcError('PRECONDITION_FAILED', 'Plugin interaction target changed');
  });
}

function issuePluginReply(sender: WebContents, kind: 'picker' | 'form' | 'forge', id: string, instance: string, timeout: number, current?: () => boolean) {
  const check = captureInteraction(sender, instance);
  windowReplies.issue(sender.mainFrame, kind, id, () => {
    try { check(); return current?.() ?? true; } catch { return false; }
  }, timeout);
}

function pluginCommand<A extends unknown[], T>(target: (e: IpcMainInvokeEvent, first?: unknown) => string | undefined,
  command: (e: IpcMainInvokeEvent, ...args: A) => Promise<T>, trustedTarget = true) {
  return (event: IpcMainInvokeEvent, ...args: A) => {
    const instance = target(event, args[0]);
    if (trustedTarget && instance) assertTrustedAppRendererEvent(event);
    const check = captureInteraction(event.sender, instance);
    return runPluginInteraction(check, () => command(event, ...args));
  };
}

function ghostIdForLogicWebContents(id: number) {
  return !isHostClientMode() && isCurrentPluginInteraction() ? lookupLogicGhost(id) : null;
}

async function resolveGhostPanelMedia(...args: Parameters<typeof resolvePanelMedia>) {
  const check = currentPluginInteractionGuard();
  const media = await resolvePanelMedia(...args);
  return currentPluginMedia(media, () => { try { check?.(); return true; } catch { return false; } });
}

function createGhostExecutionPipe(ports: Parameters<typeof createSlotExecutionPipe>[0]) {
  const execute = createSlotExecutionPipe(ports);
  return (id: string, payload: unknown, live: () => boolean) => {
    const check = currentPluginInteractionGuard();
    const current = () => {
      try { check?.(); return live(); } catch { return false; }
    };
    return dispatchPluginPipe(id, payload, current, execute, noteGhostRuntimeActivity, noteGhostAutonomousActivity, () => undefined);
  };
}

function registerPluginInteraction(
  target: (event: IpcMainInvokeEvent, first?: unknown) => string | undefined,
  register: (registrar: { handle(
    key: 'ghost-pipe:send' | 'ghosts:resolve-panel-media' | 'ghosts:inspect' | 'ghosts:request-task-approval',
    listener: Parameters<typeof ipcMain.handle>[1],
  ): void }) => void,
  trustedTarget = true,
) {
  register({ handle: (key, listener) => ipcMain.handle(key, pluginCommand(target, async (event, ...args: unknown[]) =>
    listener(event, ...args), trustedTarget)) });
}

const taskApprovalGate = new PluginTaskApprovalGate();
function requestPluginTaskApproval(id: string, isCurrent: () => boolean, confirm: (facts: GhostInstallConsentFacts) => Promise<boolean>, explicit = false, capability: PluginTaskCapability = 'tasks'): Promise<boolean> {
  const ghost = findGhostForInstanceId(id);
  if (!isCurrent()) return Promise.resolve(false);
  if (pluginCapabilityApproval(capability)(ghost)) return Promise.resolve(true);
  const owner = getActiveDataOwnerPushStamp();
  const manager = getGhostManager();
  const revision = ghostInstallApprovalToken(ghost?.approval);
  const active = () => {
    const current = getActiveDataOwnerPushStamp();
    return isCurrentPluginInteraction() && isCurrent() && owner.dataOwnerId === current.dataOwnerId && owner.ownerGeneration === current.ownerGeneration &&
      ghostInstallApprovalToken(findGhostForInstanceId(id)?.approval) === revision;
  };
  return taskApprovalGate.request(`${capability}:${id}`, JSON.stringify([owner.dataOwnerId, owner.ownerGeneration, revision]), explicit, () => ensurePluginTaskApproval(id, {
    getGhost: findGhostForInstanceId, isCurrent: active, confirm,
    approve: (pluginId, expected, current) => manager.approveTaskCapability(pluginId, expected, current, capability),
  }, capability));
}

const loadMakerHost = () => import('../maker-host/index.js');

function findGhostHostToolTargetForInstanceId(id: string): PluginHostToolGhost | null {
  return findGhostTargetForInstanceIdIn({ getGhostManager, findGhostForInstanceId }, id);
}

const inFlightHostToolCalls = new Map<string, number>();
const sharedGuestPipeInflight = new SharedGuestInflightTracker({
  getOwnerScopeKey: activeOwnerScopeKey,
  isOwnerBoundaryPending: isAppSessionBoundaryPending,
});
const UNTRACKED_GHOST_PIPE_TYPES = new Set([
  'tool-result',
  'tool-progress',
  'event-verdict',
  'file-open-result',
  'change-check-result',
]);
function runTrackedGhostPipeRequest<T>(id: string, payload: unknown, run: () => Promise<T> | T): Promise<T> {
  const raw = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload as { type?: unknown; callId?: unknown }
    : null;
  const type = typeof raw?.type === 'string' ? raw.type : '';
  if (UNTRACKED_GHOST_PIPE_TYPES.has(type)) return Promise.resolve(run());
  const callId = typeof raw?.callId === 'string' && raw.callId.length > 0 ? raw.callId : undefined;
  const sharedGuest = isPluginHostToolSharedGuestCaller(id, callId, getPendingGhostCallLookup(), isSharedGuestTurnActive);
  return sharedGuestPipeInflight.track(id, sharedGuest, run);
}
let hostToolPollGuardSingleton: PluginHostToolPollGuard | null = null;
function isPluginPollForegroundActive(pluginId: string): boolean {
  return errandSlotSingleton?.hasActiveUserGesture(pluginId) === true ||
    getGhostPipeDispatcher().hasPendingAgentCallsFor(pluginId);
}

function getHostToolPollGuard(): PluginHostToolPollGuard {
  return (hostToolPollGuardSingleton ??= new PluginHostToolPollGuard({
    isForegroundActive: isPluginPollForegroundActive,
    warn: (message, meta) => log.warn(message, meta),
  }));
}

async function requestPluginHostToolCall(id: string, payload: unknown, current: () => boolean) {
  try { return await pluginRetirement.run(id, current, valid => requestCurrentPluginHostToolCall(id, payload, valid)); }
  catch (error) {
    if (!(error instanceof PluginLifecycleInvalidated)) throw error;
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, errorCode: 'PERMISSION_DENIED' }) }] };
  }
}

async function requestCurrentPluginHostToolCall(id: string, payload: unknown, current: () => boolean) {
  let idlePollRequest = false;
  return handlePluginHostToolRequest(id, payload, current, withPluginSchedulerApproval(id, {
    getGhost: findGhostHostToolTargetForInstanceId, owner: getActiveDataOwnerPushStamp,
    modelRegistry: () => getActiveCatalog().modelRegistry ?? null,
    isSharedGuestCaller: (pluginId, callId) =>
      isPluginHostToolSharedGuestCaller(pluginId, callId, getPendingGhostCallLookup(), isSharedGuestTurnActive),
    sharedGuestInflight: sharedGuestPipeInflight,
    ...desktopPluginHostToolReaders,
    createRuntime: (server, caller, revision) => {
      const root = server === 'cindy_docs' || server === 'cindy_computer' ? ownerScopedUserDataPath('ghost-fs', caller.pluginId) : '';
      const runtime = createHostToolRuntime(
        server,
        caller,
        root,
        server === 'cindy_computer'
          ? (revision ?? ghostInstallApprovalToken(findGhostHostToolTargetForInstanceId(caller.pluginId)?.approval))
          : '',
      );
      if (!runtime) return runtime;
      return { describe: tool => runtime.describe(tool), close: () => runtime.close(), call: async (tool, args) => {
        if (!idlePollRequest) inFlightHostToolCalls.set(id, (inFlightHostToolCalls.get(id) ?? 0) + 1);
        try {
          if (root) await fs.promises.mkdir(root, { recursive: true });
          if (!current()) throw new Error('PERMISSION_DENIED');
          return await runtime.call(tool, args);
        } finally {
          if (!idlePollRequest) {
            const remaining = (inFlightHostToolCalls.get(id) ?? 1) - 1;
            if (remaining <= 0) inFlightHostToolCalls.delete(id);
            else inFlightHostToolCalls.set(id, remaining);
          }
        }
      } };
    },
    paceIdlePoll: async (input) => {
      const res = await getHostToolPollGuard().pace(input);
      if (res.isIdlePoll) idlePollRequest = true;
      else noteGhostAutonomousActivity(input.pluginId);
      return res;
    },
    recordCall: (pluginId, server, tool) => log.info('plugin host tool returned', { source: `插件 ${pluginId}`, server, tool }),
  }));
}

export async function requestPluginUiApproval(id: string, sender?: WebContents, explicit = false,
  remote?: { prompt: GhostInstallConsentPrompt; assertCurrent(): void }) {
  const ghost = findGhostForInstanceId(id);
  if (!ghost?.enabled || ghost.approval.state !== 'approved' || !pluginHasToolUi(ghost.manifest)) return { granted: false, state: 'unavailable' as const };
  if (ghost.uiCapabilityApproved === true) return { granted: true, state: 'enabled' as const };
  const revision = ghost.approval.revision;
  if (!explicit && pluginUiPromptDeclined(id, ghost.manifest.version)) return { granted: false, state: 'declined' as const };
  const mainWindow = getDeepLinkMainWindow();
  const target = sender ?? (mainWindow && isTrustedAppRendererWindow(mainWindow) ? mainWindow.webContents : undefined);
  if (!remote && (!target || target.isDestroyed())) return { granted: false, state: 'pending' as const };
  const owner = getActiveDataOwnerPushStamp();
  const manager = getGhostManager();
  const isCurrent = () => {
    const current = getActiveDataOwnerPushStamp();
    if (!isCurrentPluginInteraction() || isGhostBoundaryPending() || owner.dataOwnerId !== current.dataOwnerId ||
      owner.ownerGeneration !== current.ownerGeneration || (!remote && (!target || target.isDestroyed()))) return false;
    try { remote?.assertCurrent(); } catch { return false; }
    const latest = findGhostForInstanceId(id);
    return latest?.enabled === true &&
      latest.approval.state === 'approved' && latest.approval.revision === revision;
  };
  let declined = false;
  const granted = await taskApprovalGate.request(`ui:${id}`, JSON.stringify([owner.dataOwnerId, owner.ownerGeneration, revision]), explicit, async () => {
    let declinedByUser = false;
    const confirm = remote ? async (request: Parameters<GhostInstallConsentPrompt>[0]) => {
      const accepted = await remote.prompt(request);
      declinedByUser = !accepted;
      return accepted;
    } : createWindowGhostInstallConsentPrompt(target!, confirmed => { declinedByUser = !confirmed; });
    const accepted = await confirmPluginInteraction(() => confirm({
      installationSource: ghost.installationSource ?? { kind: 'unknown' }, trust: ghost.trust?.level, purpose: 'ui-capability', initiator: 'user', origin: 'local-file', facts: {
        kind: 'update', ghostId: id, name: ghost.manifest.name, version: ghost.manifest.version,
        previousVersion: ghost.manifest.version, added: ghostPermissionItems(ghost.manifest).filter(item => item.key === 'ui:pages'),
        removed: [], unchangedCount: 0, builtinOauthClientChanged: false,
      },
    }), isCurrent);
    if (accepted === undefined) return false;
    if (!accepted) {
      if (declinedByUser) {
        await declinePluginUiPrompt(id, ghost.manifest.version, () => {
          if (!isCurrent()) throwIpcError('PRECONDITION_FAILED', 'Plugin UI approval expired');
        });
        if (isCurrent()) {
          declined = true;
          broadcastGhostsChanged(manager.list(), false, { projectionOnly: true });
        }
      }
      return false;
    }
    return manager.approveUiCapability(id, revision, isCurrent);
  });
  if (granted && isCurrent()) { broadcastGhostsChanged(manager.list()); }
  return { granted, state: granted ? 'enabled' as const : declined ? 'declined' as const : 'pending' as const };
}

import { getPluginHostUi, isValidPluginNamespace, supportsCindyVersion, PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES, pluginHasToolUi, storedGhostHarnessAvailability } from '@cindy/plugin-protocol';
import { buildGhostRecommendationSnapshot } from './ghostRecommendationSnapshot.js';
import {
  readGhostActivityTimestampsById,
  readGhostComposerOrderHints,
  readMarketGhostUpdatedAtById,
  type GhostActivityTimestamps,
  type GhostLedgerLookup,
} from './ghostOrderMetadata.js';
import { readGhostReadmeFromDir } from './ghostReadme.js';
import {
  readGhostRecommendationEntries,
  replaceGhostRecommendations,
  markGhostRecommendationInstalled,
  recordGhostAdded,
  recordGhostUpdated,
  consumeGhostRecommendationPriority,
  forgetGhostRecommendations,
  relocateGhostRecommendations,
} from './ghostRecommendationStore.js';

import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  type GhostAppRegion,
  GHOST_CARD_HEIGHT_DEFAULT,
  GHOST_CARD_HEIGHT_MAX,
  GHOST_CARD_HEIGHT_MIN,
  GHOST_INSTALL_MANIFEST_MAX_BYTES,
  GHOST_MEDIA_CAPABILITIES,
  GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL,
  GHOST_NOTIFY_MIN_INTERVAL_MS,
  ghostInstallApprovalToken,
  ghostNetworkAuthorizationWithinCap,
  ghostNodeSecretAuthorizationWithinCap,
  ghostSetupAuthorizationWithinCap,
  ghostSettingsUiWithinCap,
  ghostSubscribeAuthorizationWithinCap,
  ghostToolParametersWithinCap,
  ghostUnknownV3FieldsWithinCap,
  isGhostInstallApprovalToken,
  ghostAppContextLanguages,
  ghostAppContextOrganization,
  ghostAppContextSessionUser,
  unreviewedGhostPermissionItems,
  ghostWebviewEntryPaths,
  ghostRequiresCindyAccount,
  isValidGhostId,
  isValidNewGhostId,
  type GhostHostNoticeKey,
  type GhostManifest,
  type GhostCindyPreferenceResult,
  type GhostMediaCapability,
  type GhostMediaModelsResult,
  type GhostMediaModelType,
  type GhostSetupAllowedAction,
  type GhostSetupAssessment,
  type GhostSetupReauthSuggest,
  type GhostVideoRefMode,
  type InstalledGhost,
  type GhostLibraryOverview,
  GHOST_HANDOFF_REF_RE,
} from '../../shared/ghost.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { onQuit } from '../lifecycle.js';
import { getRemoteOauthContext } from '../plugin-oauth/context.js';
import { withGhostSkillProjectionReconcile } from '../authBoundaryQuarantine.js';
import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  getDataOwnerLifetime,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
  type ActiveAppSession,
  type AppSessionMode,
} from '../appSessionState.js';
import { relocateGhostUserDataResources } from './ghostUserDataRelocation.js';
import {
  GhostManager,
  canUseGithubHostCredentials,
  canUseGitlabHostCredentials,
  type GhostExclusiveMutation,
  isCindyOfficialTrustInfo,
  type GhostHostTrustOverride,
  type InstallRejection,
  type UninstallRejection,
} from './GhostManager.js';
import { exportGhostPackage } from './exportGhostPackage.js';
import { GhostMutationCoordinator } from './ghostMutationCoordinator.js';
import {
  bindForgePackStagingTempDir,
  invalidateForgePackTicketsForOwner,
} from './forgePackStaging.js';
import { inspectLocalPluginInstall, inspectLocalPluginUpdate } from './localPluginPackageCore.js';
import { withGhostInstallLock } from './ghostInstallLock.js';
import {
  createPluginLogicalIdentity,
  findConflictingGhostCommand,
  findInstalledGhostByIdentity,
  findInstalledGhostByInstanceId,
  findInstalledGhostForLocalUpdate,
  findInstalledGhostForDeliveryTarget,
  installedGhostLogicalIdentity,
  installedGhostPhysicalRelId,
  blockedInstanceRegistryMarketError,
  organizationMarketPlacementError,
  installedGhostStoragePart,
  installedGhostMutationTargetToken,
  isGhostInstanceId,
  resolvePluginLibraryStorageKey,
  parsePluginInstanceId,
  pluginStoragePart,
  pluginInstallStoragePart,
  pluginNewInstallRelId,
  isValidPluginInstallRelId,
  isPluginInstanceKey,
  resolveInstalledGhost,
  hasDeliveryNamespace,
  deliveryNamespaceFields,
  LOCAL_PLUGIN_NAMESPACE,
  isOrganizationPluginNamespace,
} from '../../shared/pluginIdentity.js';
import { projectInstalledOperationAttribution } from '../../shared/pluginMarket.js';
import { LEGACY_SIMULATOR_ID, validSimulatorMigration } from '../../shared/simulatorIdentityMigration.js';
import { isValidGhostSourceStateArchiveId, type GhostInstallReceipt } from './ghostInstallReceipt.js';
import { sourceArchiveOptions, inspectMarketCommit } from './pluginSourceReplacementCore.js';
import { selectMarketPluginIdForInstance } from './pluginInstanceRegistry.js';
import {
  createNamespaceMigrationHost,
  type NamespaceMigrationHost,
} from './pluginNamespaceMigrationHost.js';
import {
  clearBuiltinTombstone,
  createTrustedBundledIdMatcher,
  listEligibleBuiltinCommands,
  listBuiltinSeedIds,
  listEnterpriseSeedIds,
  listRestorableBuiltinGhosts,
  isTrustedBuiltinSeedSource,
  provisionBuiltinGhosts,
  readBuiltinSeededIds,
  readBuiltinSeedVersion,
  readBuiltinTombstones,
  recordBuiltinTombstone,
  renameBuiltinTombstone,
  seedIsNewerThanStore,
  type ProvisionIdentity,
} from './builtinGhostProvisioner.js';
import { builtinSeedStoreInstall, isRetainedSeedMarketTarget } from './builtinSeedStoreInstall.js';
import { getAccessToken, getAuthState, getDeviceId, onAuthStateChange } from '../authManager.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { resolveBundledSystemSkillsRoot } from '../maker-host/built-in-skills.js';
import { PLUGIN_PAGE_MANUAL_SKILL_PATH } from '../../shared/pluginPageManual.mjs';
import { createMcpAppsManualResolver } from './mcpAppsManualHeaders.js';
import { createGhostOauthBrokerClient } from './ghostOauthBroker.js';
import { readRefImagesWithinBudget } from './refImageBudget.js';
import { resolveCachedGhostRepoRoot, type GhostRepoRootCacheEntry } from './repoRoot.js';
import { peekPendingCindyInstall } from './openFileInstall.js';
import { GhostRuntime } from './runtime/GhostRuntime.js';
import { GhostFileOpenerSlot, type GhostFileOpenOutcome } from './fileOpenerSlot.js';
import { isPluginFileOpenerEnabled, setPluginFileOpenerEnabled } from './fileOpenerPrefs.js';
import {
  electronSandboxAdapter,
  ensureGhostProtocolRegistered,
  revokeLegacyGhostProtocolPartition,
  ghostIdForLogicWebContents as lookupLogicGhost,
  sendToGhostLogic,
  setGhostAppContextProvider,
  setGhostConnectionsHandler,
  setGhostKvStore,
  setGhostModelsHandler,
  setGhostHarnessesHandler,
  setGhostEngineSettingsHandler,
  setGhostMediaModelsProvider,
  setGhostAgentModelsProvider,
  setGhostModelPreferencesProvider,
  setGhostModelPickerProvider,
  setGhostOauthHandler,
  setGhostSandboxDevToolsDisabled,
  setGhostSecretsHandler,
  setGhostWakeHandler,
} from './runtime/electronSandboxAdapter.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { createGhostKvStore, type GhostKvStore } from './ghostKvStore.js';
import { createDesktopGhostUninstallDataCleanup } from './ghostUninstallData.desktop.js';
import { ghostUninstallPackageOptions, runGhostUninstall, runGhostUninstallInApprovalLock, type GhostUninstallLedgerCompletion, type GhostUninstallOptions } from './ghostUninstallCore.js';
import { handleGhostModelsRequest } from './runtime/ghostModelsEndpoint.js';
import { handleGhostHarnessesRequest } from './runtime/ghostHarnessesEndpoint.js';
import { handleGhostEngineSettingsRequest } from './runtime/ghostEngineSettingsEndpoint.js';
import {
  configurePluginHarnessRegistry,
  getPluginHarnessRegistry,
  hasRunningPluginEngineTurn,
  hasPublishedNativePluginRoute,
  onPluginEngineTurnActivity,
  PLUGIN_USAGE_TIMEOUT,
  PLUGIN_USAGE_WORKER_FAILURE,
  reconcilePluginHarnesses,
} from './pluginHarnesses.js';
import { pluginEngineAccountRoot } from '../plugin-engine-accounts/paths.js';
import { createPluginHarnessUsagePersistence } from '../usage/usageSnapshotPersistenceCore.js';
import {
  handleGhostSetupStatusRequest,
  parseOauthConnectSecretKey,
  type GhostSetupProbes,
} from './ghostSetupStatus.js';
import { mobilePluginConfiguration } from './mobilePluginConfiguration.js';
import { getGhostSetupChangeBus } from './ghostSetupChangeBus.js';
import { GhostSetupManifestTracker } from './ghostSetupManifestTracker.js';
import {
  getGhostSetupCoordinator,
  type GhostSetupActionResult,
  type GhostSetupInlineActionInput,
} from './ghostSetupCoordinator.js';
import {
  getGhostSetupInteractionBridge,
  type GhostSetupInteractionResponseTarget,
} from './ghostSetupInteractionBridge.js';
import { executeGhostSetupInlineSubmission } from './ghostSetupInlineExecutor.js';
import { requestNodeSecretSetup } from './nodeSecretSetup.js';
import { executeGhostSetupConnectionSubmission } from './ghostSetupConnectionExecutor.js';
import { handleGhostSecretsRequest } from './runtime/ghostSecretsEndpoint.js';
import { handleGhostOauthRequest } from './runtime/ghostOauthEndpoint.js';
import { handleGhostConnectionsRequest } from './runtime/ghostConnectionsEndpoint.js';
import { GhostOauthAccountManager, type GhostOauthDecl } from './ghostOauthAccounts.js';
import { GhostSavedCredentialManager } from './ghostSavedCredentials.js';
import { isReusableSavedSecret } from '../../shared/pluginAccountReuse.js';
import { listReusableAccounts } from './listReusableAccounts.js';
import { withGhostOauthMutationLock } from './ghostOauthMutationLock.js';
import { createGhostOauthOwnerReconciliationGate } from './ghostOauthOwnerReconciliation.js';
import { cancelActiveGhostOauthFlow } from './ghostOauthFlow.js';
import { mapGhostOauthConnectError } from './ghostOauthSetupError.js';
import { reclaimLoopbackPort } from './portReclaim.js';
import { GhostConnectionManager, normalizeGhostConnectionHost } from './ghostConnections.js';
import { getResolvedMainLocale, rawMainString, t } from '../i18n.desktop.js';
import { refreshGhostLocalizationIfChanged } from './ghostLocalizationRefresh.js';
import type { SupportedLocale } from '../../shared/locale.js';
import { getDeepLinkMainWindow, openMainWindowPluginEngineSettings, openMainWindowSession, openMainWindowSettingsNavigation } from '../deepLink.js';
import { reconcileGhostSkillLinks, removeGhostSkillLinksForRoots, ghostSkillPluginRoot } from './skillSlot.js';
import { diagnoseScheduleHookPlugin } from './scheduleHookPluginDiagnosis.js';
import type { PluginSkillProjectionRemapTarget } from '../scheduler-host/hookCommandCore.js';
import type { PreRunHookMissingPlugin } from '@cindy/maker-scheduler';
import {
  assertGhostSkillProjectionStableOwner,
  withSharedSkillRootsLock,
} from '../authBoundaryQuarantine.js';
import { type GhostOwnerScope } from './ghostOwnerScope.js';
import {
  availableGhostsIn,
  findGhostForInstanceIdIn,
  findGhostTargetForInstanceIdIn,
  isGhostAvailableForSessionIn,
  listAvailableGhostsFrom,
  listInstalledGhostsForOwner,
} from './ghostAvailability.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
  isTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../security/trustedAppRenderer.js';
import {
  LEGACY_JIRA_CONNECTION_FILE,
  LEGACY_JIRA_RT_FILE,
  XD_ATLASSIAN_GHOST_ID,
  XD_ATLASSIAN_SECRET_KEY,
  migrateAtlassianAccountsWithResult,
} from './atlassianAccountsMigration.js';
import {
  LEGACY_GITHUB_CONNECTION_FILE,
  LEGACY_GITHUB_TOKEN_FILE,
  CINDY_GITHUB_GHOST_ID,
  CINDY_GITHUB_SECRET_KEY,
  migrateGithubAccountsWithResult,
} from './githubAccountsMigration.js';
import {
  LEGACY_GITLAB_CONNECTION_FILE,
  LEGACY_GITLAB_TOKEN_FILE,
  CINDY_GITLAB_GHOST_ID,
  CINDY_GITLAB_CONNECTION_KEY,
  migrateGitlabAccountsWithResult,
} from './gitlabAccountsMigration.js';
import {
  LEGACY_MIGRATION_MISSING,
  LEGACY_MIGRATION_RETRYABLE_FAILURE,
  legacyMigrationAvailable,
  readLegacyEncryptedValue,
  type LegacyMigrationRead,
} from './legacyMigrationRead.js';
import {
  GHOST_SCHEME,
  ghostExternalLinkUrls,
  isGhostControlPointId,
  type GhostControlPointCandidate,
  type GhostEventSourceCandidate,
  type GhostPipeRoutineSubscriptions,
  type GhostControlPointId,
  type GhostPickerModel,
  type GhostControlPointInfo,
} from '../../shared/ghost.js';
import { GhostPipeDispatcher } from './pipeDispatcher.js';
import { GhostCardService, parseCardHeightReport } from './cardService.js';
import { MailCardService } from './mailCards.js';
import { createMailDraftRecordStore } from './mailRecordStore.js';
import { prepareMailAttachmentSelection, prepareMailAttachmentUpload } from './mailAttachmentUpload.js';
import { GhostCardActionDispatcher } from './cardActionDispatch.js';
import { GhostSessionActivityTracker } from './ghostSessionActivity.js';
import { sanitizeGhostCardHtml } from './cardSanitizer.js';
import {
  getGhostCard,
  listGhostCardsBySession,
  listTaskArchiveCards,
  reassignGhostCards,
  RENAMED_BUILTIN_GHOSTS,
  updateGhostCardHeight,
  upsertGhostCard,
} from './cardStoreDb.js';
import { createMessage, updateMessageContent } from '../localDb/ipc/messages.js';
import { runAssistantReplyHook } from './assistantReplyHook.js';

import {
  deriveCindyMediaConfig,
  selectExecutableCoreMediaModels,
  type CindyCapabilityKind,
  type CindyMediaCatalogConfig,
} from './cindyMediaCatalog.js';
import { isXdGatewayProviderReady } from './cindyGatewayReadiness.js';
import {
  GhostCindySlot,
  type CindyImageCapabilities,
  type CindyVideoCapabilities,
} from './cindySlot.js';
import { GhostAgentSlot, type GhostAgentTurnRunner } from './agentSlot.js';
import { GhostErrandSlot, type GhostErrandRunner } from './errandSlot.js';
import { readPluginTaskConfig, writePluginTaskConfig, validatePluginTaskConfig, relocateGhostErrandPrefs } from './pluginTaskPrefsStore.js';
import {
  GhostNodeRuntimeBroker,
  type NodeRuntimeStartAttemptContext,
} from './nodeRuntimeBroker.desktop.js';
import { GhostPickSlot } from './pickSlot.js';
import { recordGhostPickedDir, relocateGhostPickedDirs, issueGhostPickedDirectory, getGhostPickedDirectory } from './pickGrantsStore.js';
import { GhostPreviewSlot } from './previewSlot.js';
import { GhostBrowserExtensionSlot } from './browserExtensionSlot.js';
import { createNativeBinding } from '../browser-extension/native-binding.js';
import { loadWindowsTaskbarNative } from '../windowsTaskbarNative.js';
import { broadcastTaskViewOpen, GhostTaskViewSlot } from './taskViewSlot.js';
import { readBoundContextUsage } from './contextUsageCore.js';
import { GhostSessionStateSlot, readGhostSessionStateRows } from './sessionStateSlot.js';
import { LiveScreenHost } from './liveScreenHost.js';
import { PluginLiveScreenViews } from '../remote-desktop-viewer/pluginViews.js';
import { GhostScheduleSlot, isMainShellWindowUrl } from './scheduleSlot.js';
import { GhostWorkspaceSlot, type WorkspaceSessionService } from './workspaceSlot.js';
import type { GhostTrustRegistry } from './ghostSignature.js';
import { GhostNotifySlot, sanitizeGhostNoticeText } from './notifySlot.js';
import { GhostBadgeSlot } from './badgeSlot.js';
import {
  clearGhostUnread,
  loadGhostUnread,
  markGhostUnread,
  readGhostUnread,
  relocateGhostUnread,
  type GhostUnreadEntry,
} from './ghostUnreadStore.js';
import { projectVisibleGhostUnread, selectRevokedGhostUnreadIds } from './ghostUnreadProjection.js';
import {
  getGhostControlPointInfo,
  listGhostControlPointCandidates,
  listGhostEventSourceCandidates,
  listGhostPickerModels,
  listGhostUiPrompts,
  publishedRouteModelsForGhost,
} from './ghostRuntimeQueriesCore.js';
import { GhostConfirmSlot } from './confirmSlot.js';
import {
  type GhostConfirmDialogBridge,
  type GhostConfirmPush,
  getGhostConfirmDialogBridge,
  initGhostConfirmDialogBridge,
} from './ghostConfirmDialogBridge.js';
import { GhostFormSlot } from './formSlot.js';
import { getGhostFormDialogBridge, initGhostFormDialogBridge } from './ghostFormDialogBridge.js';
import {
  confirmForgeOidcInstall,
  createForgeOidcInstallMainWindowSender,
  forgeOidcInstallConfirmFacts,
  forgeInstallOriginForMembership,
  getForgeOidcInstallConfirmBridge,
  initForgeOidcInstallConfirmBridge,
} from './forgeOidcInstallConfirmBridge.js';
import {
  abortAllGhostInstallConsentPrompts,
  assertGhostEngineInterruptionConsent,
  GhostInstallConsentRecheckError,
  obtainGhostInstallConsent,
  verifyGhostPackageApproval,
  type GhostInstallConsentDecision,
  type GhostInstallConsentPrompt,
} from './ghostInstallConsent.js';
import {
  FORGE_ALWAYS_ALLOW_RECHECK_ABORT_REASON,
  grantForgeInstallAutoConsent,
  hasForgeInstallAutoConsent,
  isApprovedForgeInstallReceiver,
  revokeForgeInstallAutoConsent,
  revokeForgeInstallAutoConsentIfDifferentSourceDir,
  subscribeForgeInstallAutoConsentGrant,
} from './ghostInstallAutoConsent.js';
import { createDesktopGhostPackageInstaller } from './ghostPackageInstall.desktop.js';
import { applyPersonalPluginUpdates, personalPluginContentHash } from './personalPluginUpdates.js';
import { packGhostDirToFile } from './forge.js';
import { snapshotInstalledGhostPackage } from './exportGhostPackage.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { GhostInstallConsentWindowBridge } from './ghostInstallConsentWindowBridge.js';
import { GhostNetworkSlot } from './networkSlot.js';
import {
  type ConnectionAudienceRejection,
  type ConnectionAudienceResolution,
  declaredOidcTokenHosts,
  isConnectionSecretReady,
  isReservedConnectionPluginSlug,
  loadConnectionAudienceResolver,
  type ConnectionAudienceResolver,
} from './connectionAudienceResolver.js';
import {
  createDebugIdentityConfirmationStore,
  debugIdentityConfirmationFor,
  DEBUG_IDENTITY_CONFIRMATIONS_FILE,
} from './debugIdentityConfirmations.js';
import {
  bindPendingMarketRecordToInspectedPackage,
  loadGhostFirstPartyFactsLoader,
  type GhostFirstPartyFactsLoader,
  type GhostFirstPartyFactsLoad,
  type GhostFirstPartyFactsOverrides,
  type GhostFirstPartyPendingMarketRecord,
  type GhostFirstPartyFactsPurpose,
} from './ghostFirstPartyFacts.js';
import {
  authorizeGhostTokenBroker,
  byokModelRelayOrganization,
  captureLegacyFirstPartyEligibility,
  isTrustedMivoSecretAlias,
  isTrustedPublicMarketPackage,
} from './ghostFirstPartyPrivilege.js';
import { isTrustedXdGhostForScriptTarget } from './ghostTrustedXdTarget.js';
import { findTrustedPublicFeishuGhostForScriptTarget } from './ghostTrustedPublicFeishuTarget.js';
import { hasConnectedDefaultOauthAccounts } from './ghostScriptAccountConnection.js';
import { classifyGhostLocalUpdateSource, type GhostLocalUpdateSourceDecision } from './ghostLocalUpdateSource.js';
import { ghostTokenBrokerInstallError } from './ghostTokenBrokerInstallError.js';
import { ghostBrokerRedirectPortInstallError } from './ghostBrokerRedirectPort.js';
import {
  ConnectionTokenProvider,
  connectionTokenRequestFor,
  type IssuedConnectionToken,
} from './connectionTokenProvider.js';
import { GHOST_FS_WATCH_IGNORE_PATTERNS, GhostFsSlot } from './fsSlot.js';
import { HostStorageService } from './storageService.js';
import { createHostStorageProviders } from './storageProviders.js';
import { GhostLibrarySlot, registerLibraryQuit } from './librarySlot.js';
import { LibraryBindingStore, assertLibraryMetaOwner, relocateLibraryMetaOwner, toLibraryValidationMessage, validateLibraryCandidateLocation } from './libraryBinding.js';
import {
  LibraryVault,
  statfsFreeBytes,
  DEFAULT_LIBRARY_LIMITS,
  readLibraryOverviewCold,
  readLibraryUsageSnapshot,
} from './libraryVault.js';
import { createHandoffFolderReceipts, handoffDirectory } from './handoffFolder.js';
import { getGhostHandoffStore, isGhostHandoffBusy } from './handoffStore.desktop.js';
export { getGhostHandoffStore } from './handoffStore.desktop.js';
import { LibraryStagingStore, relocateLibraryStagingOwner } from './libraryStaging.js';
import { LibrarySqlService, defaultLibraryDbWorkerPath } from './librarySqlService.js';
import { trashGhostLibrary } from './libraryTrash.js';
import {
  finishLegacyLibraryReattach,
  LibrarySwapNeedsRestartError,
  readLegacyLibraryReattachJournal,
  relocateOrAdoptLibraryMeta,
  startLegacyLibraryReattach,
  withPluginHeldForLibrarySwap,
  type LegacyLibraryReattachDeps,
} from './libraryLegacyReattach.js';
import { migrateGhostLibrary } from './libraryMigrate.js';
import { setGhostLibraryFileResolver } from './runtime/electronSandboxAdapter.js';
import {
  createBetterSqliteDatabase,
  resolveBetterSqliteModuleEntry,
  resolveBetterSqliteNativeBinding,
} from '../localDb/betterSqliteFactory.js';
import { getGhostGrantConfirmBridge } from './ghostGrantConfirmBridge.js';
import { getSessionFsSnapshot, getSessionRowSnapshot } from '../localDb/ipc/sessions.js';
import { getTeamByWorkerSession } from '../localDb/orcaTeamStore.js';
import { getDirDepositVault, getSaveDepositVault, isPathInsideDir } from './dirDeposit.js';
import { readInstalledGhostManifestSnapshot } from '../installedGhostManifest.js';
import {
  clearStalePluginPageActivityOnKeyChange,
  resolvePluginSessionCleanupKey,
  resolvePluginSessionInstallationKey,
} from './pluginSessionInstallationKey.js';
import { registerPluginUsageIpc } from '../plugin-usage/ipc.js';
import {
  capturePluginUsageOperationReporter,
  currentPluginUsageService,
  initializePluginUsageForegroundAdmission,
  notePluginRosterInstallation,
  invalidatePluginUsageEnabledSample,
  sampleEnabledPluginsOnForegroundInput,
  shouldSamplePluginUsageForegroundInput,
} from '../plugin-usage/current.js';
import { installPluginUsageForegroundInput } from '../plugin-usage/foregroundInput.js';
import { parsePluginViewUsageActivation, type PluginUsageEntryKind, type PluginUsageHandle, type PluginUsageOutcome } from '../../shared/pluginUsage.js';
import { findFeatureRetirement } from '../../shared/featureRetirements.js';
import { PluginInvocations, type InvocationSource, type PluginInvocationObserver } from '../plugin-usage/invocations.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { collectEnabledPluginUsageSample, pluginUsageIdentity } from '../plugin-usage/identity.js';
import {
  PluginMarketLedger,
  type PluginMarketInstallationRecord,
} from '../plugin-market/ledger.js';
import {
  installedMarketManifestIdentity,
  type InstalledMarketManifestIdentity,
} from '../plugin-market/installedManifestIdentity.js';
import { createOrganizationPrefixStore } from '../plugin-market/organizationPrefixStore.js';
import {
  type GhostSubscriptionGateway,
  GhostActivityTracker,
  GhostTurnTranslator,
  createGhostPrimarySessionFocusTracker,
  createGhostSessionFocusTracker,
  GhostTapPendingQueue,
  GhostTurnOriginTracker,
  resolveGhostPrimarySessionId,
  isIndependentChildUsageReceipt,
  type GhostInteractionActivityKind,
  type MinimalAgentEvent,
} from './subscriptionGateway.js';
import { GhostTaskEventIndex } from './taskEventIndex.js';
import {
  CINDY_GITHUB_PR_CARD_TOOL,
  TurnPrPublishTracker,
  isPrPublishFallbackTurnOrigin,
  runPublishedPrCardFallback,
} from './prPublishFallback.js';
import { classifyGhostVisibility } from './ghostVisibility.desktop.js';
import { workdirWriteVerdict } from './fsSlot.js';
import {
  buildGhostHostCapabilities,
  ghostManifestWithApprovedHostTools,
  deriveGhostSessionContext,
  ghostSecretExplicitInjectHosts,
  toGhostSessionContextSnapshot,
} from '../../shared/ghost.js';
import type { PrRef } from '../git-context/prRefExtractor.js';
import { trackCardPrRefs } from '../git-context/prRefsStore.js';
import { setTaskChangeListener } from '../localDb/taskEvents.js';
import {
  GhostExternalLinkGate,
  GhostPreviewGate,
  parseGhostPanelMediaUrl,
  resolveGhostPanelMedia as resolvePanelMedia,
} from './previewGate.js';
import { runGhostExternalLinkNavigation } from './ghostExternalLinkNavigation.js';
import { runGhostPreviewNavigation } from './ghostPreviewNavigation.js';
import { ownerScopedGhostPartitionForInstalledGhost, resolveGhostWebviewPartitionClaim } from './ghostWebviewPartition.js';
import { createGhostResourceUsageReader } from './ghostResourceUsage.js';
import { openOrgImSettings, readOrgImStatus, readRegisteredOrgImLane } from './orgImHostRequestCore.js';
import {
  ghostSecretSaved,
  readGhostOauthManifestForUninstall,
  readGhostSecret,
  readGhostSecretStrict,
  getProviderSecretStore,
  readCustomProviderKey,
  readGhostSecretTail,
  removeGhostSecret,
  migrateGhostSecrets,
  removeGhostSecrets,
  listGhostAccountReferenceKeys,
  migrateInstalledGhostSecretAliases,
  storeGhostSecret,
} from '../secrets/providerSecretStore.js';
import { getActiveCatalog, getXdGatewayModels } from '../maker-host/active-catalog.js';
import {
  getGrokAccessToken,
  getGrokOAuthCredentialGeneration,
  hasGrokOAuthLogin,
} from '../maker-host/grok-oauth-login.desktop.js';
import { invalidateXaiBridgeAuth } from '../maker-host/xai-auth-invalidation-host.js';
import {
  isModelDisabled,
  isModelDisabledWithUniqueLegacyBasename,
  isProviderDisabled,
  type MediaCapability,
  type ProviderView,
  type Provider,
  type ProviderMediaModel,
  xaiApiOfficialRuntimeAgents,
  XAI_API_CUSTOM_PROVIDER_ID,
} from '@cindy/model-providers';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { isCatalogMediaModelVisible } from './mediaDisplayVisibility.js';
import { readProviderOrder } from '../maker-host/provider-order-store.js';
import { getGhostGithubReleaseRepository } from '@cindy/plugin-protocol';
import { GHOST_FEATURE_MODELS_PUBLIC_PRICES } from '@cindy/plugin-protocol';
import { GITHUB_PLUGIN_RELEASE_PROGRESS_CHANNEL, type GithubPluginReleaseInstallResult } from '../../shared/githubPluginRelease.js';
import { installGithubPluginRelease } from './githubPluginInstallCore.js';
import { checkGithubPluginRelease, downloadGithubPluginRelease, installCheckedGithubPluginRelease } from './githubPluginRelease.js';
import { compareAppUpdateVersions } from '../updateVersionPolicy.js';
import { guardedOutboundFetch, outboundFetch, createOutboundHttpAgent } from '../maker-host/outbound-fetch.desktop.js';
import { setGhostToolApprovalResolver } from '../maker-host/mcp-tool-approval-policy.js';
import {
  createHostToolRuntime,
  disposePluginHostTools,
  hasPluginHostTools,
  hostServiceCatalog,
  reconcilePluginHostTools,
} from '../mcp-integrations/hostToolCaller.js';
import { getDesktopHostTerminalService } from '../terminal/terminalService.desktop.js';
import { SharedGuestInflightTracker, composePendingGhostCallLookup, handlePluginHostToolRequest, isPluginHostToolSharedGuestCaller, resolvePendingGhostCallSessionIds, type PendingGhostCallLookup, type PluginHostToolGhost, type PluginHostToolPorts } from './hostToolSlot.js';
import { isSharedGuestTurnActive, isSharedGuestTurnEvent, withSharedGuestInput } from '../maker-host/sharedGuestTurnRegistry.js';
import { withPluginSchedulerApproval } from './pluginSchedulerApproval.js';
import { getSharedGhCliTokenSource, invalidateSharedGhCliTokenSource } from '../git-context/ghCliTokenSource.js';
import { openGithubSignIn, readLocalGithubToken } from '../git-context/githubSetupIpc.js';
import { connectGithubDevice, githubDeviceLoginAvailable, startGithubDeviceLogin } from '../git-context/githubDeviceLogin.js';
import { bindingStore } from '../im/binding.js';
import { copyPrivateDeviceCode } from '../plugin-oauth/deviceCodeClipboard.js';
import { hasCodexOAuthLoginReadOnly } from '../maker-host/codex-oauth-readiness.js';
import { getEffectiveAuxiliaryModelLabel } from '../utility-model/resolveAuxiliaryModelChain.js';
import { isKnownEmbeddingModel } from '@cindy/embedding-client';
import { resolveOneshotCatalogModel } from '../utility-model/textOneshotPinOptions.js';
import { hasOneshotProviderCredential } from '../utility-model/oneshotProviderUsability.js';
import { readGhostCindyInflightLimit, relocateGhostCindyPrefs } from './cindyPrefsStore.js';
import { createGhostComposerListHandler, withGhostComposerHostRead, type GhostComposerHostRead } from './ghostComposerIpc.js';
import { createGhostDisplayListHandler } from './ghostDisplayListIpc.js';
import { GHOST_COMPOSER_LIST_CHANNEL } from '../../shared/ghostComposer.js';
import {
  isGhostDisabledForWorkdir,
  listDisabledGhostIdsForWorkdir,
  normalizeWorkdirKey,
  relocateGhostWorkdirPrefs,
  setGhostDisabledForWorkdir,
} from './ghostWorkdirPrefs.js';
import {
  forgetGhostRecentUsage,
  loadGhostRecentIds,
  markGhostRecentlyUsed,
  relocateGhostRecentUsage,
} from './ghostRecentUsageStore.js';
import { createXaiImageChannel } from './xaiImageClient.js';
import {
  getCindyVideoProviderRegistry,
  withCindyMediaBillingSession,
} from '../mcp-integrations/cindyProxyMedia.js';
import { getCindyProxySearchService } from '../mcp-integrations/cindyProxySearch.js';
import { normalizeImageParameters } from '../cindy-media/imageParameters.js';
import { ImageChannelRegistry, decodeImageResponse } from './imageChannelRegistry.js';
import { getCustomProvider } from '../maker-host/custom-provider-store.js';
import { isProviderRouteMutationInProgress, getProviderRouteCredentialRevision } from '../maker-host/provider-route.js';
import { geminiImageAgent, geminiImageConnectionId, resolveGeminiImageKey, savedGeminiRouteMatches } from '../maker-host/gemini-image-connection.js';
import { createGeminiImageChannel } from './geminiImageClient.js';
import { createCodexImageChannel } from './codexImageClient.js';
import { codexImageAccountKind, createAccountCodexImageChannel, getCodexImageAuthBinding } from './codexImageAuthBinding.js';
import { createGatewayImageClient } from '../cindy-proxy-media/api/gatewayImageClient.js';
import {
  createByokImageChannel,
  pruneDynamicImageChannels,
  registerByokImageChannels,
} from './byokImageChannel.js';
import { createCustomImageChannel, registerCustomImageChannels } from './customImageChannel.js';
import { readByokCredential, readByokInferenceBase, readByokPluginDirectory, boundByokModelsForRecord, hasUnidentifiedByokPluginBinding, matchesByokBindingId, setByokPluginInstallState } from '../model-access/byokCredentials.js';
import type { AgentKind } from '@cindy/model-providers';
import { resolveCustomMediaConnection, isCustomVideoProvider, customMediaAgents as declaredCustomMediaAgents, customMediaGuideProtocol, mediaGuideScope, mediaGuideTarget, isCustomMediaGuideProvider } from './customMediaConnection.js';
import { videoConnectionRevision } from '../cindy-media/customVideoProtocol.js';
import { createXaiVideoProviders } from '../cindy-proxy-media/video/providers/xai.js';
import * as blobStore from '../cindy-media/blobStore.desktop.js';
import { callCindyMedia } from '../cindy-media/invocationService.js';
import { invokeLegacyMedia, legacyVideoReceipt } from '../cindy-media/legacyMediaInvocation.js';
import { createMediaDownloadContext } from '../cindy-media/mediaDownloadApproval.js';
import { probeImageSize } from './imageProbe.js';
import { canShareSubscriptionImage } from '../cindy-media/sharedSubscriptionImage.js';
import {
  configureProviderMediaRuntime,
  listProviderMediaModels,
  type ProviderMediaRuntimeModel,
  type ProviderVideoConnection,
} from '../cindy-media/providerMediaRuntime.js';
import { loadPluginMediaAvailability } from './pluginMediaCatalogFallback.js';
import * as ledger from '../cindy-media/ledger.js';
import { ingestMedia, supportedMime } from '../cindy-media/ingest.js';
import { captureMediaRefCompensationScope, withMediaRefCompensation } from '../cindy-media/refCompensationJournal.desktop.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { recordGhostCallMedia } from './ghostMediaLedger.js';
import { resolveGhostMediaHandoverTarget } from './ghostMediaHandoverTargetTracker.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { ghostSetupNavigationForAction } from './ghostSetupNavigation.js';
import { assessPluginSetup, pluginSetupProbes, pluginOauthReauthSuggestion } from './pluginSetupService.js';
import { resolveGatewayConnection } from '../model-access/gatewayConnection.js';
import { createPluginMediaRequester } from '../model-access/pluginMediaRequest.js';
import { getVideoSettlementObserver } from '../usage/gatewayVideoSettlementObservation.js';
import { isModelAccessReady, isModelAccessTransientlyUnavailable } from '../model-access/readiness.js';
import {
  fetchMediaInvocationGuide,
  filterEnabledGatewayMediaModels,
  isMediaModelExecutable,
  isMediaModelExecutableForLegacyInput,
  listExecutableMediaModels,
  supportsMediaCapability,
} from '../model-access/mediaModels.js';
import { getCurrentDbClientUserId, getDbClient } from '../localDb/client/current.js';
import * as localDbSchema from '../localDb/schema.js';
import { eq } from 'drizzle-orm';
import { requireAppCapability } from '../appCapabilities.js';
import {
  hasLegacyOwnerNamespaceClaim,
  listLegacyOwnerProjectionRoots,
  listLegacyGhostPluginSources,
  listLegacyGhostTombstoneRoots,
  recoverLegacyGhostPlugins,
} from '../ownerNamespaceMigration.js';
import {
  LEGACY_GHOST_RECOVERY_RETRY_CHANNEL,
  LEGACY_GHOST_RECOVERY_STATUS_CHANNEL,
  createLegacyGhostRecoveryIpcHandlers,
} from './legacyGhostRecoveryIpc.js';
import { restoreBuiltinPlugin, provisionManagedBuiltin, withBuiltinChange } from './restoreBuiltinPluginCore.js';
import { readPluginRecoveryStatus, settleRecoveredPlugins } from './legacyPluginRecoveryCore.js';
import type { LegacyGhostRecoveryStatus } from '../../shared/legacyGhostRecovery.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import type { ComposerSnapshotDelivery } from '../mcp-apps/composerSnapshotCore.js';

const log = createLogger('brain');

function getGhostOwnerPushStamp(): DataOwnerPushStamp | undefined {
  try {
    return getActiveDataOwnerPushStamp();
  } catch {
    return undefined;
  }
}

function isSameGhostOwnerStamp(a: DataOwnerPushStamp, b: DataOwnerPushStamp): boolean {
  return a.dataOwnerId === b.dataOwnerId && a.ownerGeneration === b.ownerGeneration;
}

function isGhostOwnerStampCurrent(ownerStamp: DataOwnerPushStamp | undefined): boolean {
  if (ownerStamp === undefined) return true;
  const current = getGhostOwnerPushStamp();
  return current !== undefined && isSameGhostOwnerStamp(ownerStamp, current);
}

function sendGhostWindowPush(
  window: BrowserWindow,
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
): void {
  sendGhostContentsPush(window.webContents, channel, payload, ownerStamp);
}

function sendGhostContentsPush(
  contents: WebContents,
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
): void {
  if (ownerStamp !== undefined && !isGhostOwnerStampCurrent(ownerStamp)) return;
  const stamp = ownerStamp ?? getGhostOwnerPushStamp();
  if (stamp === undefined || (stamp.dataOwnerId === null && stamp.ownerGeneration === 0)) {
    contents.send(channel, payload);
  } else {
    contents.send(channel, payload, stamp);
  }
}

function broadcastGhostWindowPush(
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) sendGhostWindowPush(window, channel, payload, ownerStamp);
  }
}

function sendGhostTrustedWindowPush(
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
): number {
  let sent = 0;
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || !isTrustedAppRendererWindow(window)) continue;
    sendGhostWindowPush(window, channel, payload, ownerStamp);
    sent += 1;
  }
  return sent;
}

function currentGhostAppContextUser() {
  const state = getAuthState();
  return ghostAppContextSessionUser({
    user: state.isAuthenticated ? state.user : null,
    boundaryPending: isAppSessionBoundaryPending(),
    session: getActiveAppSession(),
  });
}

function currentGhostAppContext() {
  const region: GhostAppRegion = CURRENT_CINDY_REGION === 'global' ? 'global' : 'cn';
  return {
    ok: true as const,
    context: {
      region,
      ...ghostAppContextLanguages(getResolvedMainLocale()),
      ...ghostAppContextOrganization(currentGhostAppContextUser()),
    },
  };
}

let managerSingleton: GhostManager | null = null;
let ghostSetupManifestTrackerSingleton: GhostSetupManifestTracker | null = null;

function getGhostSetupManifestTracker(): GhostSetupManifestTracker {
  if (!ghostSetupManifestTrackerSingleton) {
    ghostSetupManifestTrackerSingleton = new GhostSetupManifestTracker(
      getGhostSetupChangeBus(),
      isGhostAvailableForActiveSession,
    );
  }
  return ghostSetupManifestTrackerSingleton;
}

const ghostMutationCoordinator = new GhostMutationCoordinator();

function captureGhostMutationOwner(): ActiveAppSession {
  if (isAppSessionBoundaryPending()) {
    throw new Error('账号切换中，已取消本次 Plugin 操作');
  }
  return getActiveAppSession();
}

function isSameGhostMutationOwner(expectedOwner: ActiveAppSession): boolean {
  if (isAppSessionBoundaryPending()) return false;
  const currentOwner = getActiveAppSession();
  return (
    currentOwner.mode === expectedOwner.mode &&
    currentOwner.dataOwnerId === expectedOwner.dataOwnerId &&
    currentOwner.generation === expectedOwner.generation
  );
}

function beginGhostMutation(expectedOwner?: ActiveAppSession): () => void {
  if (isAppSessionBoundaryPending()) {
    throw new Error('账号切换中，已取消本次 Plugin 操作');
  }
  const currentOwner = getActiveAppSession();
  if (expectedOwner) {
    if (
      currentOwner.mode !== expectedOwner.mode ||
      currentOwner.dataOwnerId !== expectedOwner.dataOwnerId ||
      currentOwner.generation !== expectedOwner.generation
    ) {
      throw new Error('账号已切换，已取消本次 Plugin 操作');
    }
  }
  return ghostMutationCoordinator.acquire();
}

export function captureGhostMutationOwnerForMcp(): ActiveAppSession {
  return captureGhostMutationOwner();
}

export function acquireGhostMutationLeaseForMcp(expectedOwner: ActiveAppSession): () => void {
  return beginGhostMutation(expectedOwner);
}

export async function connectGhostGithubAccount(input: {
  sessionId: string; reauthorize?: boolean; signal?: AbortSignal; assertCurrent(): void;
}): Promise<Record<string, unknown> | null> {
  const ghost = findAvailableGhost('cindy-github');
  if (!ghost || !isCindyOfficialTrustInfo(ghost.trust)
    || !ghost.manifest.network?.secrets?.some(secret => secret.source === 'gh-cli')) return null;
  const owner = captureGhostMutationOwner();
  return connectGithubDevice({ ...input, ghost: { id: ghost.manifest.id, name: ghost.manifest.name },
    assertCurrent: () => {
      input.assertCurrent();
      const current = findAvailableGhost('cindy-github');
      if (!ghostOwnerScope.isStable?.(owner) || !current || current.dir !== ghost.dir
        || !isCindyOfficialTrustInfo(current.trust) || JSON.stringify(current.approval) !== JSON.stringify(ghost.approval))
        throw new Error('AUTH_FAILED');
    } }, {
    available: githubDeviceLoginAvailable,
    probe: () => getSharedGhCliTokenSource().probeAvailability(),
    start: startGithubDeviceLogin,
    acquireCommitLease: () => beginGhostMutation(owner),
    invalidateTokenCache: invalidateSharedGhCliTokenSource,
    openCard: cardInput => {
      const bridge = getGhostSetupInteractionBridge();
      if (!bridge) throw new Error('AUTH_FAILED');
      return openDeviceAuthorizationCard(cardInput, { bridge,
        openExternal: url => shell.openExternal(url),
        copyDeviceCode: code => copyPrivateDeviceCode(clipboard, code),
        copy: { title: authorizationText('pluginDeviceAuthorization.githubTitle'),
          description: authorizationText('pluginDeviceAuthorization.githubDescription') } });
    },
  });
}

function isSameAppSession(a: ActiveAppSession, b: ActiveAppSession): boolean {
  return a.mode === b.mode && a.dataOwnerId === b.dataOwnerId && a.generation === b.generation;
}

const ghostOwnerScope: GhostOwnerScope = {
  capture: () => captureGhostMutationOwner(),
  isCurrent: (scope) =>
    !!scope && isSameAppSession(scope as ActiveAppSession, getActiveAppSession()),
  isStable: (scope) =>
    !!scope &&
    !isAppSessionBoundaryPending() &&
    isSameAppSession(scope as ActiveAppSession, getActiveAppSession()),
  onInvalidated: (ghostId) => {
    try {
      getGhostRuntime().stop(ghostId);
    } catch (error) {
      log.warn('stale Ghost owner runtime stop failed', {
        ghostId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
};

function currentLegacyGhostMigrationSession(): {
  mode: ActiveAppSession['mode'];
  dataOwnerId: string | null;
  user: { id: string } | null;
} {
  const session = getActiveAppSession();
  return {
    mode: session.mode,
    dataOwnerId: session.dataOwnerId,
    user: session.mode === 'cloud' && session.dataOwnerId ? { id: session.dataOwnerId } : null,
  };
}

function getLegacyGhostRecoveryStatusForActiveSession(): LegacyGhostRecoveryStatus {
  return readPluginRecoveryStatus(currentLegacyGhostMigrationSession(), app.getPath('userData'),
    isAppSessionBoundaryPending(), builtinSeedRootDirs(), currentProvisionIdentity(), app.isPackaged, log, false);
}

async function retryLegacyGhostRecoveryForActiveSession(): Promise<LegacyGhostRecoveryStatus> {
  const expectedOwner = captureGhostMutationOwner();
  if (expectedOwner.mode !== 'cloud' || !expectedOwner.dataOwnerId) {
    return getLegacyGhostRecoveryStatusForActiveSession();
  }
  const initialStatus = getLegacyGhostRecoveryStatusForActiveSession();
  if (!initialStatus.canRetry) return initialStatus;
  if (initialStatus.deferredReason === 'legacy-discovery-incomplete') return initialStatus;

  const releaseMutation = beginGhostMutation(expectedOwner);
  try {
    const shouldAbort = (): boolean =>
      isAppSessionBoundaryPending() || !isSameAppSession(expectedOwner, getActiveAppSession());
    if (shouldAbort()) return getLegacyGhostRecoveryStatusForActiveSession();
    const authorizedStatus = getLegacyGhostRecoveryStatusForActiveSession();
    if (!authorizedStatus.canRetry) return authorizedStatus;
    if (authorizedStatus.deferredReason === 'legacy-discovery-incomplete') return authorizedStatus;

    const existingGhosts = getGhostManager().list();
    const existingGhostById = new Map(existingGhosts.map((ghost) => [installedGhostStoragePart(ghost), ghost]));
    const existingGhostDirs = new Map(
      existingGhosts.map((ghost) => [installedGhostStoragePart(ghost), ghost.dir]),
    );
    type StoppedActiveGhost = {
      ghost: InstalledGhost;
      browserRuntimeRunning: boolean;
      nodeRuntimeRunning: boolean;
    };
    const stoppedActiveGhosts = new Map<string, StoppedActiveGhost>();
    const legacySources = listLegacyGhostPluginSources(
      expectedOwner.dataOwnerId,
      app.getPath('userData'),
    );
    const excludedBuiltinIds = new Set(
      listLegacyGhostTombstoneRoots(expectedOwner.dataOwnerId, app.getPath('userData')).flatMap(
        (root) => readBuiltinTombstones(root),
      ),
    );
    const reservedBuiltinCommands = new Set(
      listEligibleBuiltinCommands(
        builtinSeedRootDirs(),
        currentProvisionIdentity(),
        excludedBuiltinIds,
        log,
      ),
    );
    for (const source of legacySources) {
      const activeDir = existingGhostDirs.get(source.id);
      if (activeDir !== undefined && path.resolve(activeDir) !== path.resolve(source.dir)) continue;
      const browserRuntimeRunning = getGhostRuntime().stateOf(source.id) === 'running';
      const nodeRuntimeRunning = getGhostNodeRuntimeBroker().stateOf(source.id) === 'running';
      getGhostRuntime().stop(source.id);
      getGhostNodeRuntimeBroker().stop(source.id);
      const activeGhost = existingGhostById.get(source.id);
      if (activeGhost) {
        stoppedActiveGhosts.set(source.id, {
          ghost: activeGhost,
          browserRuntimeRunning,
          nodeRuntimeRunning,
        });
      }
    }
    const restoreGhostRuntimes = (ghost: InstalledGhost, stopped: StoppedActiveGhost): void => {
      spawnIfResident(ghost);
      if (
        stopped.browserRuntimeRunning &&
        !isResidentBrowserGhost(ghost.manifest) &&
        isGhostAvailableForActiveSession(installedGhostStoragePart(ghost)) &&
        ghost.enabled
      ) {
        void getGhostRuntime()
          .spawn(ghost)
          .catch((error) =>
            log.warn('recovery on-demand ghost spawn error', {
              id: ghost.manifest.id,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      }
      if (
        stopped.nodeRuntimeRunning &&
        ghost.manifest.node?.lifecycle !== 'resident' &&
        isGhostAvailableForActiveSession(installedGhostStoragePart(ghost)) &&
        ghost.enabled
      ) {
        void getGhostNodeRuntimeBroker()
          .startForRecovery(ghost)
          .catch((error) =>
            log.warn('recovery on-demand ghost node spawn error', {
              id: ghost.manifest.id,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      }
    };
    const restartStoppedActiveGhosts = (): void => {
      for (const stopped of stoppedActiveGhosts.values()) {
        restoreGhostRuntimes(stopped.ghost, stopped);
      }
    };
    let result;
    try {
      result = await recoverLegacyGhostPlugins(
        {
          mode: 'cloud',
          dataOwnerId: expectedOwner.dataOwnerId,
          user: { id: expectedOwner.dataOwnerId },
        },
        undefined,
        {
          shouldAbort,
          reservedCommands: reservedBuiltinCommands,
          rejectReservedIds: app.isPackaged,
        },
      );
    } catch (error) {
      if (!shouldAbort()) restartStoppedActiveGhosts();
      throw error;
    }
    if (shouldAbort()) return getLegacyGhostRecoveryStatusForActiveSession();
    if (result.moved === 0 && !result.provisioningStateMoved && !result.recoveredIds?.length) {
      restartStoppedActiveGhosts();
      return getLegacyGhostRecoveryStatusForActiveSession();
    }
    if (result.moved > 0 || result.provisioningStateMoved || result.recoveredIds?.length) {
      brainRootCache = null;
      const restoredBeforeReconcile = getGhostManager().list();
      const movedGhostIds = new Set<string>();
      for (const ghost of restoredBeforeReconcile) {
        const instanceId = installedGhostStoragePart(ghost);
        const previousDir = existingGhostDirs.get(instanceId);
        if (previousDir !== undefined && path.resolve(previousDir) !== path.resolve(ghost.dir)) {
          movedGhostIds.add(instanceId);
          getGhostRuntime().stop(installedGhostStoragePart(ghost));
          getGhostNodeRuntimeBroker().stop(installedGhostStoragePart(ghost));
        }
      }
      const recoveredLegacyIds = [...(result.recoveredIds ?? [])];
      if (recoveredLegacyIds.length > 0) {
        try {
          await settleRecoveredPlugins(expectedOwner.dataOwnerId, result, getGhostManager());
        } catch (err) {
          log.warn('recovered legacy ghost backfill pass failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const builtinReconcileSucceeded =
        result.deferredReason !== 'concurrent-live-instances' &&
        (await scheduleBuiltinReconcile('legacy-recovery')) === 'completed';
      if (shouldAbort()) return getLegacyGhostRecoveryStatusForActiveSession();
      const ghosts = getGhostManager().list();
      for (const ghost of ghosts) {
        const instanceId = installedGhostStoragePart(ghost);
        const previousDir = existingGhostDirs.get(instanceId);
        const relocatedExistingGhost =
          movedGhostIds.has(instanceId) ||
          (previousDir !== undefined && path.resolve(previousDir) !== path.resolve(ghost.dir));
        if (relocatedExistingGhost) ensureGhostProtocolRegistered(ghost);
        const stopped = stoppedActiveGhosts.get(instanceId);
        if (relocatedExistingGhost && stopped) {
          restoreGhostRuntimes(ghost, stopped);
        } else if (builtinReconcileSucceeded && previousDir === undefined) {
          spawnIfResident(ghost);
        }
      }
      notifyHostRosterChanged('legacy-restore', ghosts.map(installedGhostStoragePart).filter(id =>
        !existingGhostDirs.has(id) || movedGhostIds.has(id) || recoveredLegacyIds.includes(id)), expectedOwner.dataOwnerId);
      broadcastGhostsChanged(ghosts);
    }
    return getLegacyGhostRecoveryStatusForActiveSession();
  } finally {
    releaseMutation();
  }
}

export function waitForGhostMutations(): Promise<void> {
  return ghostMutationCoordinator.waitForIdle();
}

export function isGhostAvailableForActiveSession(id: string): boolean {
  return isGhostAvailableForSessionIn(managerSingleton, id);
}

function availableGhosts(): InstalledGhost[] {
  return availableGhostsIn(getGhostManager);
}

function projectGhostForRenderer(
  ghost: InstalledGhost,
  timestamps?: GhostActivityTimestamps,
  batch?: {
    ledgerLookup?: GhostLedgerLookup;
    byokDirectory?: ReturnType<typeof readByokPluginDirectory>;
  },
): InstalledGhost {
  const withTimestamps =
    timestamps && (timestamps.installedAt !== undefined || timestamps.updatedAt !== undefined)
      ? {
          ...ghost,
          ...(timestamps.installedAt !== undefined ? { installedAt: timestamps.installedAt } : {}),
          ...(timestamps.updatedAt !== undefined ? { updatedAt: timestamps.updatedAt } : {}),
        }
      : ghost;
  try {
    const runtimeManifest = ghost.manifest;
    const storeId = installedGhostStoragePart(ghost);
    const oauthManager = getGhostOauthAccountManager();
    let expiredAccountCount = 0;
    let oauthScopeStale: { secretKey: string; missingScopeCount: number } | undefined;
    if (typeof oauthManager.projectSecretStates === 'function') {
      const projected = oauthManager.projectSecretStates(storeId, runtimeManifest);
      expiredAccountCount = projected.expiredAccountCount;
      oauthScopeStale = projected.oauthScopeStale;
    } else {
      expiredAccountCount = (runtimeManifest.network?.secrets ?? []).reduce(
        (count, secret) =>
          secret.source === 'oauth' && secret.oauth
            ? count +
              oauthManager.clientMigrationExpiredAccountCount(storeId, secret.key)
            : count,
        0,
      );
      const suggest = getGhostOauthReauthSuggest(runtimeManifest, storeId);
      if (suggest) {
        oauthScopeStale = {
          secretKey: suggest.secretKey,
          missingScopeCount: suggest.missingScopeCount,
        };
      }
    }
    let record: ReturnType<ReturnType<typeof getPluginMarketLedger>['installationForAuthorization']> = null;
    if (typeof ghost.namespace === 'string' && ghost.namespace !== 'local') {
      if (batch?.ledgerLookup) {
        const lookup = batch.ledgerLookup({ ghostId: ghost.manifest.id, namespace: ghost.namespace });
        if (lookup.kind === 'invalid') throw new Error('Plugin market ledger is unreadable');
        record = lookup.kind === 'found' ? lookup.record : null;
      } else {
        record = getPluginMarketLedger().installationForAuthorization({ ghostId: ghost.manifest.id, namespace: ghost.namespace });
      }
    }
    const directory = batch?.byokDirectory ?? readByokPluginDirectory();
    const managedBy = record?.byokManaged && record.installed && record.sha256 === ghost.installedPackageSha256
      ? directory.providers.filter(p => p.pluginEngine?.pluginId === (record.byokBindingId ?? record.pluginId)
        && p.pluginEngine.ghostId === record.ghostId).map(p => p.name) : undefined;
    const byokBindingRequired = ghost.approval.state === 'approved' && !ghost.approvedByokModelRelay?.length
      && isByokAcpBridgeManifest(runtimeManifest)
      && record?.source === 'market' && record.scope === 'organization' && record.installed && !record.byokManaged
      && record.sha256 === ghost.installedPackageSha256 && directory.live && directory.authoritative
      && directory.organizationId === record.organizationId && !hasUnidentifiedByokPluginBinding(directory.providers)
      && boundByokModelsForRecord(record, directory) === undefined
      && !hasPublishedNativePluginRoute(ghost, storedGhostHarnessAvailability(
        publishedHarnessesStore().read(storeId), runtimeManifest.harnesses?.map(harness => harness.id) ?? [],
      ));
    return {
      ...withTimestamps,
      ...(managedBy ? { byokManagedBy: managedBy } : {}),
      ...(byokBindingRequired ? { byokBindingRequired: true as const } : {}),
      ...(expiredAccountCount > 0 ? { oauthAuthorizationExpired: { expiredAccountCount } } : {}),
      ...(oauthScopeStale ? { oauthScopeStale } : {}),
    };
  } catch (error) {
    log.warn('ghost oauth renderer projection omitted', {
      ghostId: ghost.manifest.id,
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return withTimestamps;
  }
}

function findAvailableGhost(id: string, namespace?: string | null): InstalledGhost | null {
  const resolved = resolveInstalledGhost(availableGhosts(), id, namespace);
  return resolved.status === 'unique' ? resolved.ghost : null;
}

export function findGhostForInstanceId(id: string, namespace?: string | null): InstalledGhost | null {
  return findGhostForInstanceIdIn({ getGhostManager, isGhostAvailableForActiveSession, availableGhosts }, id, namespace);
}

function readHandoffKey(id: string) {
  if (!getActiveDataOwnerPushStamp().dataOwnerId || isGhostBoundaryPending()) return null;
  return managerSingleton?.readHandoffStorageKey(id, manifest =>
    getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(manifest)) ?? null;
}

export const handoffFolders = createHandoffFolderReceipts({
  store: getGhostHandoffStore,
  key: readHandoffKey,
  localOwner: () => getActiveDataOwnerPushStamp().dataOwnerId && !isGhostBoundaryPending() ? activeOwnerScopeKey() : null,
  owner: () => {
    const local = getActiveDataOwnerPushStamp();
    if (!local.dataOwnerId || isGhostBoundaryPending()) return null;
    if (!isHostClientMode()) return activeOwnerScopeKey();
    const host = getAuthState();
    return host.canEnterApp && !host.ownerBoundaryPending && host.dataOwnerId === local.dataOwnerId
      ? JSON.stringify([activeOwnerScopeKey(), host.ownerGeneration]) : null;
  },
  open: dir => shell.openPath(dir),
});

const handoffWindows = new WeakSet<WebContents>();
function trackHandoffWindow(sender: WebContents) {
  if (handoffWindows.has(sender)) return;
  handoffWindows.add(sender);
  const revoke = () => handoffFolders.revoke(sender);
  onceWebContentsEvent(sender, 'destroyed', revoke);
  onWebContentsEvent(sender, 'render-process-gone', revoke);
  onWebContentsEvent(sender, 'did-start-navigation', (details, _url, inPlace, mainFrame) => {
    if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? inPlace)) revoke();
  });
  onWebContentsEvent(sender, 'did-navigate', revoke);
}

function libraryStorageKeyFor(id: string): string | null {
  return resolvePluginLibraryStorageKey(id, findGhostForInstanceId(id));
}

function findGhostForPhysicalStoragePart(id: string): InstalledGhost | null {
  return availableGhosts().find((ghost) => installedGhostStoragePart(ghost) === id) ?? null;
}

export function resolveGitlabPluginToken(host: string): string | null {
  const ghost = findGhostForPhysicalStoragePart(CINDY_GITLAB_GHOST_ID);
  if (ghost?.manifest.id !== CINDY_GITLAB_GHOST_ID || !ghost.enabled || ghost.approval?.state !== 'approved') {
    return null;
  }
  if (!ghost.manifest.network?.connections?.some((decl) => decl.key === CINDY_GITLAB_CONNECTION_KEY)) return null;
  return getGhostConnectionManager().resolveTokenByHost(CINDY_GITLAB_GHOST_ID, CINDY_GITLAB_CONNECTION_KEY, host);
}

export function findAvailableGhostForAuthorization(
  id: string,
  namespace?: string | null,
): InstalledGhost | null {
  return findAvailableGhost(id, namespace);
}

export function listAvailableGhostsForAuthorization(): InstalledGhost[] {
  return availableGhosts();
}

let fileOpenerSlotSingleton: GhostFileOpenerSlot | null = null;
function getGhostFileOpenerSlot(): GhostFileOpenerSlot {
  if (!fileOpenerSlotSingleton) {
    fileOpenerSlotSingleton = new GhostFileOpenerSlot({
      listGhosts: availableGhosts,
      instanceId: installedGhostStoragePart,
      isEnabledByUser: isPluginFileOpenerEnabled,
      isRunning: (id) => getGhostRuntime().stateOf(id) === 'running',
      wake: async (ghost) => {
        const r = await getGhostRuntime().spawnForTool(ghost);
        if (!r.ok) throw new Error(r.reason);
      },
      isCurrent: (ghost) => {
        const id = installedGhostStoragePart(ghost);
        const current = findGhostForInstanceId(id);
        return current?.enabled === true && isPluginFileOpenerEnabled(id) &&
          ghostInstallApprovalToken(current.approval) === ghostInstallApprovalToken(ghost.approval);
      },
      send: (id, payload) => sendToGhostLogic(id, payload),
      log,
    });
  }
  return fileOpenerSlotSingleton;
}

export function openFileWithPluginFileOpener(
  filePath: string,
  requestIsCurrent: () => boolean,
): Promise<GhostFileOpenOutcome> {
  return getGhostFileOpenerSlot().open(filePath, requestIsCurrent);
}

export async function listInstalledGhostsAsync(): Promise<InstalledGhost[]> {
  return listInstalledGhostsForOwner(ghostOwnerScope, getGhostManager);
}

export async function listAvailableGhostsAsync(): Promise<InstalledGhost[]> {
  return listAvailableGhostsFrom(listInstalledGhostsAsync);
}

async function listGhostNotificationCandidates(): Promise<InstalledGhost[]> {
  const owner = ghostOwnerScope.capture();
  if (!ghostOwnerScope.isCurrent(owner) || !ghostOwnerScope.isStable(owner)) return [];
  const ghosts = await getGhostManager().listNotificationCandidatesAsync();
  if (!ghostOwnerScope.isCurrent(owner) || !ghostOwnerScope.isStable(owner)) return [];
  const accountServices = getAppCapabilities().canUseCindyAccountServices;
  return ghosts.filter(ghost => accountServices || !ghostRequiresCindyAccount(ghost.manifest));
}

function findGhostNotificationTarget(instanceKey: string): InstalledGhost | null {
  if (isAppSessionBoundaryPending()) return null;
  const ghost = getGhostManager().findInstalledInstance(instanceKey);
  if (!ghost || (!getAppCapabilities().canUseCindyAccountServices && ghostRequiresCindyAccount(ghost.manifest))) return null;
  return ghost;
}

export function findTrustedXdGhostForScript(id: string): InstalledGhost | null {
  const ghost = findAvailableGhostForAuthorization(id, 'xd') ?? findAvailableGhostForAuthorization(id);
  if (!ghost) return null;
  const storagePart = installedGhostStoragePart(ghost);
  const loaded = loadGhostFirstPartyFactsForGhost(storagePart, 'runtime');
  return isTrustedXdGhostForScriptTarget(ghost, loaded, getGhostManager().isPendingLegacyNamespace(storagePart))
    ? ghost : null;
}

export function findTrustedPublicFeishuGhostForScript(): InstalledGhost | null {
  return findTrustedPublicFeishuGhostForScriptTarget(
    availableGhosts(),
    (ghost) => loadGhostFirstPartyFactsForGhost(installedGhostStoragePart(ghost), 'runtime'),
  );
}

export function isGhostOauthAccountConnectedForScript(ghost: InstalledGhost): boolean {
  return hasConnectedDefaultOauthAccounts(
    ghost,
    (instanceKey, secretKey, decl) => getGhostOauthAccountManager().listAccounts(instanceKey, secretKey, decl),
  );
}

export function getHostPluginPreferenceContext() {
  return availableGhosts().map(ghost => {
    const agent = !!ghost.manifest.workspace || ghost.manifest.agent?.errand === true || ghost.manifest.agent?.tasks === true;
    return { id: ghost.manifest.id, name: ghost.manifest.name, supported: {
      cindy: !!ghost.manifest.cindy, agent,
      model: ghost.manifest.showTaskPreferences !== false && (agent || (ghost.manifest.cindy?.text ?? []).includes('oneshot')),
      mainView: !!ghost.manifest.mainView,
    } };
  });
}

function requireGhostAvailableForActiveSession(id: string): void {
  if (!isGhostAvailableForActiveSession(id)) {
    if (isAppSessionBoundaryPending()) {
      throwIpcError(
        'PRECONDITION_FAILED',
        'Plugin owner is switching; retry after the boundary settles.',
      );
    }
    throwIpcError('PERMISSION_DENIED', 'This Plugin requires a Cindy account.');
  }
}

export function suspendCindyAccountGhosts(): void {
  if (!runtimeSingleton) return;
  for (const ghost of managerSingleton?.list() ?? []) {
    if (!ghostRequiresCindyAccount(ghost.manifest)) continue;
    const key = installedGhostStoragePart(ghost);
    runtimeSingleton.stop(key);
    getGhostNodeRuntimeBroker().stop(key);
  }
}

export async function interruptGhostCallsForAccountBoundary(): Promise<void> {
  const failures: unknown[] = [];
  try { await pluginRetirement.retireAllForAccountBoundary(); } catch (error) { failures.push(error); }
  try {
    clearCardActionPending();
    taskEventIndex.replace([]);
    setTaskChangeListener(undefined);
    managerSingleton?.disposeNotificationIndex();
    await revokePluginAppServers();
    pluginDownloads.abortAll();
    cancelActiveGhostOauthFlow();
    await getBotAuthorizationService()?.dispose();
    getGhostSetupInteractionBridge()?.cleanupAll('session_aborted');
    getGhostGrantConfirmBridge()?.cleanupAll('session_aborted');
    getGhostConfirmDialogBridge()?.cancelAll();
    getGhostFormDialogBridge()?.cancelAll();
    modelPickerSingleton?.cancel();
    getForgeOidcInstallConfirmBridge()?.cancelAll();
    installConsentWindowBridge.cancelAll();
    abortAllGhostInstallConsentPrompts();
    runtimeSingleton?.destroyAll();
    fsSlotSingleton?.disposeAll();
    await networkSlotSingleton?.disposeAll();
    resetNodeRuntimeBrokerForAccountBoundary();
    liveScreenHostSingleton?.clearAll();
    pluginDeviceSync.reset();
    pluginLiveScreenViews.endAll();
    await getGhostLibrarySlot().disposeAll();
    panelGuestRegistrySingleton?.dispose();
    if (libraryExtraDirSync) {
      await libraryExtraDirSync(null, requireCurrentPluginInteraction).catch((error) => {
        log.warn('library extraDirs owner-boundary sync failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    await getGhostSetupCoordinator()?.waitForActionsIdle();
  } catch (error) { failures.push(error); }
  if (failures.length) throw new AggregateError(failures, 'Plugin account cleanup was incomplete');
}

function listGhostOwnerProjectionRoots(): string[] {
  const activeOwnerRoot = ownerScopedUserDataPath();
  return [
    ...new Set([
      path.join(activeOwnerRoot, 'brain'),
      path.join(activeOwnerRoot, 'cindy-brain'),
      path.join(activeOwnerRoot, 'ghost-install-state'),
      ...listLegacyOwnerProjectionRoots(app.getPath('userData')),
    ]),
  ];
}

export async function suspendAllGhosts(): Promise<void> {
  clearCardActionPending();
  await revokePluginAppServers();
  runtimeSingleton?.destroyAll();
  ghostIdleReaperSingleton?.reset();
  hostToolPollGuardSingleton?.clear();
  resetNodeRuntimeBrokerForAccountBoundary();
  liveScreenHostSingleton?.clearAll();
  ghostLastActivityAt.clear();
  brainRootCache = null;
  const roots = listGhostOwnerProjectionRoots();
  const skillCleanup = await removeGhostSkillLinksForRoots(roots, undefined,
    roots.map((root) => path.join(ghostSkillPluginRoot(root), 'skills')),
    withSharedSkillRootsLock);
  for (const warning of skillCleanup.warnings) {
    log.warn('ghost owner skill cleanup warning', { warning });
  }
  if (skillCleanup.blockers.length > 0) {
    for (const blocker of skillCleanup.blockers) {
      log.error('ghost owner skill cleanup blocked account boundary', { blocker });
    }
    throw new Error(`ghost owner skill cleanup incomplete (${skillCleanup.blockers.length})`);
  }
}
let ipcRegistered = false;
type DesktopPluginHostToolReaders = Pick<PluginHostToolPorts, 'modelPriceOverrides' | 'providerInfo'>;
let desktopPluginHostToolReaders: DesktopPluginHostToolReaders = {};
let panelGuestRegistrySingleton: GhostPanelGuestRegistry | null = null;
function getGhostPanelGuestRegistry(): GhostPanelGuestRegistry {
  if (!panelGuestRegistrySingleton) {
    panelGuestRegistrySingleton = new GhostPanelGuestRegistry({ log });
  }
  return panelGuestRegistrySingleton;
}

export function attachGhostPanelGuestWebContents(
  instanceKey: string,
  ownerId: number,
  guest: GhostPanelGuestWebContentsLike,
  options: { token?: string; scope?: string },
): void {
  panelGuestRegistrySingleton?.attachGuest(instanceKey, ownerId, guest, options);
}

let brainRootCache: GhostRepoRootCacheEntry | null = null;
function brainRootDir(): string {
  brainRootCache = resolveCachedGhostRepoRoot(brainRootCache, activeOwnerScopeKey(), {
    userDataDir: ownerScopedUserDataPath(),
    exists: (p) => fs.existsSync(p),
    rename: (from, to) => fs.renameSync(from, to),
    log,
  });
  return brainRootCache.rootDir;
}

function builtinSeedRootDirs(): string[] {
  const base = app.isPackaged
    ? path.join(process.resourcesPath, 'builtin-ghosts')
    : path.join(app.getAppPath(), 'resources', 'builtin-ghosts');
  return [path.join(base, 'official'), path.join(base, 'xd')];
}

function isTrustedBundledSource(id: string, sourceDir: string): boolean {
  return isTrustedBuiltinSeedSource(builtinSeedRootDirs(), id, sourceDir);
}

export function ghostForgeForbiddenRootDirs(): string[] {
  return [...getGhostManager().managedRootDirs(), ...builtinSeedRootDirs()];
}

function hasDisabledMarker(dir: string): boolean {
  try {
    fs.lstatSync(path.join(dir, '.disabled'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
}

function currentProvisionIdentity(): ProvisionIdentity | null {
  const state = getAuthState();
  if (!state.isAuthenticated || !state.user) return null;
  return {
    userId: state.user.id,
    email: state.user.email,
  };
}

let builtinReconcileChain: Promise<void> = Promise.resolve();

type BuiltinReconcileOutcome = 'completed' | 'deferred' | 'failed' | 'retry-pending';
interface BuiltinReconcileScope {
  scopeKey: string;
  dataOwnerId: string | null;
}

let stableOwnerPostCommitTask:
  ((reason: string, scope: BuiltinReconcileScope) => Promise<BuiltinReconcileOutcome>) | null =
  null;

const HANDOFF_SWEEP_DELAY_MS = 30_000;
let handoffSweepTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleHandoffSweep(scope: BuiltinReconcileScope): void {
  if (handoffSweepTimer) clearTimeout(handoffSweepTimer);
  handoffSweepTimer = null;
  if (scope.dataOwnerId === null) return;
  handoffSweepTimer = setTimeout(() => {
    handoffSweepTimer = null;
    if (activeOwnerScopeKey() !== scope.scopeKey || isAppSessionBoundaryPending()) return;
    void getGhostHandoffStore().sweep().catch((err) => {
      log.warn('对话交接副本清理失败', { error: err instanceof Error ? err.message : String(err) });
    });
  }, HANDOFF_SWEEP_DELAY_MS);
  handoffSweepTimer.unref?.();
}

export function runStableOwnerPostCommitTask(
  reason: string,
  scope: BuiltinReconcileScope,
): Promise<BuiltinReconcileOutcome> {
  return stableOwnerPostCommitTask?.(reason, scope) ?? Promise.resolve('deferred');
}

const quenchedResidentBuiltinIds = new Set<string>();

function scheduleBuiltinReconcile(
  reason: string,
  expectedScope: BuiltinReconcileScope = {
    scopeKey: activeOwnerScopeKey(),
    dataOwnerId: getActiveAppSession().dataOwnerId,
  },
): Promise<BuiltinReconcileOutcome> {
  const scheduled = builtinReconcileChain
    .catch((err) => {
      log.warn('builtin ghost activation error; reconcile chain resumed', {
        error: err instanceof Error ? err.message : String(err),
      });
    })
    .then(async () => {
      const activeSession = getActiveAppSession();
      if (
        activeOwnerScopeKey() !== expectedScope.scopeKey ||
        activeSession.dataOwnerId !== expectedScope.dataOwnerId
      ) {
        log.info('builtin ghost reconcile skipped: stale owner scope', { reason });
        return 'deferred' as const;
      }
      try {
        return await reconcileBuiltinGhosts(reason, expectedScope.dataOwnerId);
      } catch (err) {
        log.warn('builtin ghost reconcile error', {
          reason,
          error: err instanceof Error ? err.message : String(err),
        });
        return 'failed' as const;
      }
    });
  builtinReconcileChain = scheduled.then(() => undefined);
  return scheduled;
}

const RETIRED_BUILTIN_GHOSTS: readonly string[] = [
  'cindy-slack',
];

function cleanupRetiredGhostData(id: string): void {
  try {
    removeGhostSecrets(id);
  } catch (err) {
    log.warn('retired ghost secret cleanup failed', {
      id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  for (const target of [
    ownerScopedUserDataPath('ghost-kv', `${id}.json`),
    ownerScopedUserDataPath('ghost-mail-records', `${id}.json`),
    ownerScopedUserDataPath('ghost-mail-records', `${id}.json.bak`),
    ownerScopedUserDataPath('ghost-fs', id),
  ]) {
    try {
      if (!fs.existsSync(target)) continue;
      fs.rmSync(target, { recursive: true, force: true });
      log.info('retired ghost data removed', { id, target });
    } catch (err) {
      log.warn('retired ghost data cleanup failed', {
        id,
        target,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function migrateGhostKvOnRename(fromId: string, toId: string): void {
  try {
    const dir = ownerScopedUserDataPath('ghost-kv');
    const fromFile = path.join(dir, `${fromId}.json`);
    const toFile = path.join(dir, `${toId}.json`);
    if (!fs.existsSync(fromFile) || fs.existsSync(toFile)) return;
    fs.copyFileSync(fromFile, toFile);
    log.info('ghost kv migrated after builtin rename', { fromId, toId });
  } catch (err) {
    log.warn('ghost kv migrate failed', {
      fromId,
      toId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function assertGhostRelocationDbReady(): void {
  const ownerId = getActiveAppSession().dataOwnerId;
  if (!ownerId || getCurrentDbClientUserId() !== ownerId) {
    throw new Error('Ghost relocation database owner is not ready');
  }
  getDbClient();
}

function assertGhostRelocationIdle(part: string): void {
  if (hasPendingGhostCalls(part) || hasRunningGhostErrand(part) ||
      hasRunningGhostCindyWork(part) || hasRunningPluginEngineTurn(part) ||
      fsSlotSingleton?.hasInFlightRequests(part) ||
      networkSlotSingleton?.hasInFlightRequests(part) || isGhostHandoffBusy(part)) {
    throw new Error('Ghost relocation is waiting for active work to finish');
  }
}

async function relocateGhostUserData(
  fromPart: string, toPart: string,
): Promise<void> {
  if (fromPart === toPart) return;
  const unblockHandoff = getGhostHandoffStore().blockForRelocation([fromPart, toPart]);
  try {
    await withActiveOwnerGhostOauthMutationLock(fromPart, () => relocateIdleGhostUserData(fromPart, toPart));
    await relocateGhostAccountReuseReferences(fromPart, toPart);
  } finally {
    unblockHandoff();
  }
}

async function relocateIdleGhostUserData(
  fromPart: string, toPart: string,
): Promise<void> {
  assertGhostRelocationIdle(fromPart);
  const ownerKey = activeOwnerScopeKey();
  const assertCurrent = (): void => {
    if (activeOwnerScopeKey() !== ownerKey || isAppSessionBoundaryPending()) {
      throw new Error('Ghost relocation owner changed');
    }
    assertGhostRelocationDbReady();
  };
  assertCurrent();
  getGhostOauthAccountManager().invalidateGhost(fromPart);
  getGhostOauthAccountManager().invalidateGhost(toPart);
  getBotAuthorizationService()?.invalidatePlugin(fromPart);
  getBotAuthorizationService()?.invalidatePlugin(toPart);
  runtimePluginHost.dropGhost(fromPart);
  runtimePluginHost.dropGhost(toPart);
  const slot = getGhostLibrarySlot();
  slot.setRelocating(fromPart, true);
  slot.setRelocating(toPart, true);
  try {
    await slot.disposeGhost(fromPart);
    await slot.disposeGhost(toPart);
    await relocateGhostUserDataResources(fromPart, toPart, {
      userDataPath: ownerScopedUserDataPath,
      assertCurrent,
      imBindings: (from, to) => {
        const restore = isValidGhostSourceStateArchiveId(from);
        const pluginId = restore ? to : from;
        clearPluginImPairingCandidates(pluginId);
        return relocatePluginImBindings(pluginId, restore ? from : to, restore, assertCurrent);
      },
      tasks: (from, to) => {
        if (!pluginTaskRelocator) throw new Error('Plugin task storage is not ready for source archival');
        return pluginTaskRelocator(from, to);
      },
      secrets: (from, to) => { migrateGhostSecrets(from, to); },
      libraryBinding: (from, to) => getGhostLibraryBindingStore().relocateBinding(from, to),
      libraryMeta: async (from, to) => {
        const binding = await getGhostLibraryBindingStore().getBinding(to, { strict: true });
        assertCurrent();
        const root = binding ? path.join(binding.root, to) : ownerScopedUserDataPath('libraries', to);
        await relocateLibraryMetaOwner(root, from, to, assertCurrent);
        assertCurrent();
        await relocateLibraryStagingOwner(
          ownerScopedUserDataPath('library-staging', to), from, to, ownerKey, assertCurrent,
        );
      },
      workdirPreferences: relocateGhostWorkdirPrefs,
      cindyPreferences: relocateGhostCindyPrefs,
      companionPayloadPreferences: (from, to) => {
        const restore = isValidGhostSourceStateArchiveId(from);
        return relocateCompanionPayloadPlugins(restore ? to : from, restore ? from : to, restore, assertCurrent);
      },
      errandPreferences: relocateGhostErrandPrefs,
      pickedDirectories: relocateGhostPickedDirs,
      media: ledger.relocateGhostMediaRefs,
      cards: async (from, to) => {
        await getGhostCardService().relocateGhost(from, to);
        assertCurrent();
        await reassignGhostCards(from, to);
      },
      unread: relocateGhostUnread,
      recommendations: relocateGhostRecommendations,
      recentUsage: relocateGhostRecentUsage,
    });
  } finally {
    try {
      await slot.disposeGhost(fromPart);
      await slot.disposeGhost(toPart);
    } finally {
      slot.setRelocating(fromPart, false);
      slot.setRelocating(toPart, false);
    }
  }
}

async function reconcileBuiltinGhosts(
  reason: string,
  dataOwnerId: string | null,
): Promise<BuiltinReconcileOutcome> {
  let releaseMutation: () => void;
  try {
    releaseMutation = beginGhostMutation(captureGhostMutationOwner());
  } catch {
    log.info('builtin ghost reconcile skipped: app session boundary', { reason });
    return 'deferred';
  }
  let migrationNeedsRetry = false;
  try {
    const manager = getGhostManager();
    if (dataOwnerId !== null) {
      try {
        const migration = await manager.migrateLegacyApprovalsOnce();
        migrationNeedsRetry =
          migration.retryPending.length > 0 || manager.hasPendingLegacyApprovalMigration();
      } catch (err) {
        migrationNeedsRetry = true;
        log.warn('legacy ghost approval migration pass failed', {
          reason,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (dataOwnerId !== null) {
      for (const ghost of manager.list()) {
        const instanceKey = installedGhostStoragePart(ghost);
        if ((ghost.manifest.id !== 'cindy-web-search' && ghost.manifest.id !== 'xd-mivo') ||
          instanceKey !== ghost.manifest.id) continue;
        await withGhostInstallLock(ghost.manifest.id, async () => {
          const current = manager.findInstalledInstance(instanceKey);
          if (!current || current.approval.state !== 'approved') return;
          const loaded = loadGhostFirstPartyFactsForGhost(instanceKey, 'runtime');
          const originalSearch = current.manifest.id === 'cindy-web-search' &&
            (manager.isPendingLegacyNamespace(instanceKey) || current.namespaceState === 'confirmed');
          const eligible = originalSearch || (loaded.kind === 'ready' && (current.manifest.id === 'xd-mivo'
            ? isTrustedMivoSecretAlias(loaded.facts, manager.isPendingLegacyNamespace(instanceKey))
            : manager.readLegacyFirstPartyEligible(instanceKey) || isTrustedPublicMarketPackage(loaded.facts)));
          try {
            if (!migrateInstalledGhostSecretAliases({ instanceKey, ghostId: current.manifest.id, eligible })) migrationNeedsRetry = true;
          } catch {
            migrationNeedsRetry = true;
            log.warn('historical plugin credential migration deferred', { instanceKey });
          }
        });
      }
    }
    const approvalNeedsRetry = await manager.runExclusiveMutation((mutation) =>
      reconcileBuiltinGhostsLocked(reason, dataOwnerId, manager, mutation),
    );
    migrationNeedsRetry ||= approvalNeedsRetry;
  } finally {
    releaseMutation();
  }
  return migrationNeedsRetry ? 'retry-pending' : 'completed';
}

async function reconcileBuiltinGhostsLocked(
  reason: string,
  dataOwnerId: string | null,
  manager: GhostManager,
  mutation: GhostExclusiveMutation,
): Promise<boolean> {
  return withBuiltinChange(manager, {
    hold: key => pluginRetirement.holdAdmission(key),
    stop: key => pluginRetirement.retire(key, 'plugin-update').then(() => stopPluginAppInstance(key)),
    resume(ghost) {
      if (pluginRetirement.admit(installedGhostStoragePart(ghost)) === null) spawnIfResident(ghost);
    },
  }, (key, beforeChange, restart) => applyBuiltinGhostReconcile(reason, dataOwnerId, manager, mutation, key, beforeChange, restart));
}

async function applyBuiltinGhostReconcile(
  reason: string, dataOwnerId: string | null, manager: GhostManager, mutation: GhostExclusiveMutation,
  instanceKeyFor: (relId: string) => string, beforeChange: (relId: string) => Promise<void>, restart: Set<string>,
): Promise<boolean> {
  const renameDisabledCarry = new Map<string, boolean>();
  if (dataOwnerId !== null) {
    for (const [fromId, toId] of RENAMED_BUILTIN_GHOSTS) {
      if (renameBuiltinTombstone(brainRootDir(), fromId, toId, log)) {
        log.info('builtin ghost tombstone carried over rename', { fromId, toId });
      }
      renameDisabledCarry.set(toId, hasDisabledMarker(path.join(brainRootDir(), fromId)));
    }
  }
  let tipShown = false;
  let outcome: Awaited<ReturnType<typeof provisionBuiltinGhosts>>;
  try {
    outcome = await provisionManagedBuiltin(mutation, {
      seedRootDirs: builtinSeedRootDirs(),
      repoRootDir: brainRootDir(),
      identity: currentProvisionIdentity(),
      storeInstall: (id, installedDir, seedDir) => builtinSeedStoreInstall(id, installedDir, {
        rootDir: brainRootDir(), manager, ledger: getPluginMarketLedger(), seedDir,
      }),
      onApplyStart: () => {
        tipShown = true;
        broadcastGhostProvisioning(true);
      },
      log,
    }, beforeChange, rel => {
      const instanceKey = instanceKeyFor(rel);
      getGhostRuntime().stop(instanceKey);
      getGhostNodeRuntimeBroker().stop(instanceKey);
      getGhostAgentSlot().clearGhost(instanceKey);
      getGhostErrandSlot().clearGhost(instanceKey);
    });
  } finally {
    if (tipShown) broadcastGhostProvisioning(false);
  }
  if (dataOwnerId !== null) {
    for (const [fromId, toId] of RENAMED_BUILTIN_GHOSTS) {
      migrateGhostKvOnRename(fromId, toId);
    }
    for (const retiredId of RETIRED_BUILTIN_GHOSTS) {
      cleanupRetiredGhostData(retiredId);
    }
    for (const manifest of outcome.installed) {
      if (!renameDisabledCarry.get(manifest.id)) continue;
      try {
        mutation.writeDisabledMarker(outcome.approvedInstallRelIds[manifest.id]);
        log.info('builtin ghost disabled state carried over rename', { id: manifest.id });
      } catch (err) {
        log.warn('builtin ghost disabled carry failed', {
          id: manifest.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  const changedApprovals = new Set<string>();
  let approvalNeedsRetry = outcome.retryPending === true;
  const healedResidentIds: string[] = [];
  for (const manifest of outcome.approved) {
    const installedRelId = outcome.approvedInstallRelIds[manifest.id];
    const instanceKey = instanceKeyFor(installedRelId);
    try {
      const changed = await mutation.approveTrustedBundledInstall(
        manifest, !hasDisabledMarker(path.join(brainRootDir(), ...installedRelId.split('/'))),
        { sourceDir: outcome.approvedSourceDirs[manifest.id], installedRelId, beforeChange: () => beforeChange(installedRelId) },
      );
      if (changed) changedApprovals.add(instanceKey);
      if (quenchedResidentBuiltinIds.delete(instanceKey)) {
        healedResidentIds.push(instanceKey);
        changedApprovals.add(instanceKey);
      }
    } catch (err) {
      approvalNeedsRetry = true;
      await beforeChange(installedRelId);
      await mutation.removeInstallApproval(installedRelId);
      getGhostRuntime().stop(instanceKey);
      getGhostNodeRuntimeBroker().stop(instanceKey);
      getGhostAgentSlot().clearGhost(instanceKey);
      getGhostErrandSlot().clearGhost(instanceKey);
      if (isResidentBrowserGhost(manifest) || manifest.node?.lifecycle === 'resident') {
        quenchedResidentBuiltinIds.add(instanceKey);
      }
      changedApprovals.add(instanceKey);
      log.warn('builtin ghost approval receipt failed; approval revoked', {
        id: manifest.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (
    outcome.installed.length === 0 &&
    outcome.updated.length === 0 &&
    outcome.removed.length === 0 &&
    !changedApprovals.size
  ) {
    return approvalNeedsRetry;
  }
  for (const [reason, ids] of [
    ['restore-builtin', outcome.installed.map(item => item.id)],
    ['builtin-update', [...new Set([...outcome.updated.map(item => item.id), ...changedApprovals])]],
    ['builtin-remove', outcome.removed],
  ] as const) {
    if (ids.length) notifyHostRosterChanged(reason, ids, dataOwnerId);
  }
  log.info('builtin ghost reconcile applied changes', {
    reason,
    installed: outcome.installed.map((m) => m.id),
    updated: outcome.updated.map((m) => m.id),
    removed: outcome.removed,
    approvalChanged: changedApprovals.size > 0,
  });
  broadcastGhostsChanged(manager.list(), true);
  for (const manifest of outcome.installed) {
    restart.add(instanceKeyFor(outcome.approvedInstallRelIds[manifest.id]));
  }
  for (const id of healedResidentIds) {
    restart.add(id);
  }
  return approvalNeedsRetry;
}


let namespaceMigrationHost: NamespaceMigrationHost | null = null;
function getNamespaceMigrationHost(): NamespaceMigrationHost {
  if (!namespaceMigrationHost) {
    namespaceMigrationHost = createNamespaceMigrationHost({
      activeOwnerScopeKey,
      isAppSessionBoundaryPending,
      getGhostManager: () => getGhostManager(),
      getPluginMarketLedger,
      getAuthState,
      createOrganizationPrefixStore,
      ownerScopedUserDataPath,
      brainRootDir,
      readInstalledGhostManifestSnapshot,
      oauthLockExists: (ghostId) => fs.existsSync(ghostOauthMutationLockPath(ghostId)),
      hasPendingWork: (ghostId) => hasPendingGhostCalls(ghostId) || hasRunningGhostErrand(ghostId) ||
        hasRunningGhostCindyWork(ghostId) || hasRunningPluginEngineTurn(ghostId),
      runtimeState: (instanceKey) => runtimeSingleton?.stateOf(instanceKey),
      nodeRuntimeRunning: (instanceKey) => nodeRuntimeBrokerSingleton?.stateOf(instanceKey) === 'running',
      stopRuntime: (instanceKey) => { getGhostRuntime().stop(instanceKey); },
      stopNodeRuntime: async (instanceKey) => { await stopPluginAppInstance(instanceKey); await pluginRetirement.retire(instanceKey); await getGhostNodeRuntimeBroker().stopAndWait(instanceKey); },
      spawnIfResident: (ghostId) => {
        const ghost = managerSingleton?.list().find((candidate) =>
          candidate.namespaceState === 'pending' &&
          installedGhostPhysicalRelId(candidate) === ghostId);
        if (ghost) spawnIfResident(ghost, true);
      },
      captureGhostMutationOwner,
      beginGhostMutation,
      log,
    });
  }
  return namespaceMigrationHost;
}

export function readInitializedGhostUninstallRoster(): InstalledGhost[] | null {
  return managerSingleton?.readUninstallRoster() ?? null;
}

export function getGhostManager(): GhostManager {
  if (!managerSingleton) {
    const trustedBundledIds = createTrustedBundledIdMatcher({
      getSeedRootDirs: () => builtinSeedRootDirs(),
      isPackaged: () => typeof app !== 'undefined' && app.isPackaged === true,
      getListIds: () => listBuiltinSeedIds,
    });
    managerSingleton = new GhostManager({
      getRootDir: brainRootDir,
      getRootDirForRead: () => brainRootCache?.ownerScopeKey === activeOwnerScopeKey() ? brainRootCache.rootDir : null,
      getStateDir: () => ownerScopedUserDataPath('ghost-install-state'),
      getOwnerContextKey: activeOwnerScopeKey,
      onChanged: broadcastGhostsChanged,
      getLocale: getResolvedMainLocale,
      trustRegistry: loadGhostTrustRegistry(),
      isTrustedBundledId: trustedBundledIds.isTrusted,
      prepareTrustedBundledIds: trustedBundledIds.createScanMatcher,
      wasBuiltinSeeded: (id) => readBuiltinSeededIds(brainRootDir()).includes(id),
      isTokenBrokerAuthorized: (manifest) => {
        const brokerSlugs = [...new Set(
          (manifest.network?.secrets ?? [])
            .map((secret) => secret.oauth?.tokenBroker)
            .filter((slug): slug is string => slug !== undefined),
        )];
        return brokerSlugs.length > 0
          ? brokerSlugs.every((slug) => isGhostTokenBrokerAuthorized(manifest.id, 'install', undefined, slug))
          : isGhostTokenBrokerAuthorized(manifest.id, 'install');
      },
      classifyPendingNamespace: (ghostId, marketSyncCompleted) =>
        getNamespaceMigrationHost().classifyPendingNamespaceForGhost(ghostId, marketSyncCompleted === true),
      captureLegacyFirstPartyEligibility: (ghostId, approvedPackageSha256) => {
        const records = getPluginMarketLedger().installationsForGhost(ghostId).filter((record) =>
          record.installed && record.source === 'market' && record.scope === 'public' &&
          record.organizationId === null && record.namespace == null && record.sha256 === approvedPackageSha256);
        return records.length === 1 && captureLegacyFirstPartyEligibility({
          legacyExistingInstall: true,
          ghostId,
          namespace: null,
          approved: true,
          approvedPackageSha256,
          marketRecord: { ...records[0]!, approvedPackageSha256 },
        });
      },
      readUnconfirmedConfirmationEvidence: (record) =>
        getNamespaceMigrationHost().readUnconfirmedConfirmationEvidence(record),
      canReclaimLegacyBareInstance: (input) =>
        getNamespaceMigrationHost().canReclaimLegacyBareInstance(input),
      isNamespaceMigrationBusy: (ghostId) => getNamespaceMigrationHost().isNamespaceMigrationBusy(ghostId),
      marketIdentityForScan: () => {
        try {
          const read = getPluginMarketLedger().createNamespaceMigrationLookup();
          return (instance) => {
            const lookup = read(instance.ghostId);
            if (lookup.kind !== 'found') return null;
            const pluginId = selectMarketPluginIdForInstance(instance, lookup.records ?? []);
            return pluginId ? { pluginId } : null;
          };
        } catch {
          return () => null;
        }
      },
      sourcesForInstance: (record, receipt) => {
        try {
          const snapshot = getPluginMarketLedger().createListingLookup({ trackCurrent: false });
          const lookup = snapshot.lookup({ ghostId: record.ghostId, namespace: record.namespace });
          const subject = resolveDefaultInstallSubject(getActiveAppSession());
          return {
            publishingSource: projectPluginPublishingSource(record, receipt, lookup),
            installationSource: projectPluginInstallationSource(record, receipt, lookup),
            organizationAdopted: projectPluginOrganizationAdopted(record, receipt, lookup),
            defaultSidebarPlacement: subject === null ? undefined
              : projectPluginDefaultSidebarPlacement(record, receipt, lookup,
                id => snapshot.isDefaultInstallSuppressed(subject, id)),
          };
        } catch {
          return {
            publishingSource: projectPluginPublishingSource(record, receipt, { kind: 'invalid' }),
            installationSource: projectPluginInstallationSource(record, receipt, { kind: 'invalid' }),
          };
        }
      },
      prepareListingSources: () => {
        try {
          const snapshot = getPluginMarketLedger().createListingLookup();
          const subject = resolveDefaultInstallSubject(getActiveAppSession());
          return {
            project: (record, receipt) => {
              const lookup = snapshot.lookup({ ghostId: record.ghostId, namespace: record.namespace });
              return {
                publishingSource: projectPluginPublishingSource(record, receipt, lookup),
                installationSource: projectPluginInstallationSource(record, receipt, lookup),
                organizationAdopted: projectPluginOrganizationAdopted(record, receipt, lookup),
                defaultSidebarPlacement: subject === null ? undefined
                  : projectPluginDefaultSidebarPlacement(record, receipt, lookup,
                    id => snapshot.isDefaultInstallSuppressed(subject, id)),
              };
            },
            isCurrent: snapshot.isCurrent,
          };
        } catch {
          return {
            project: (record, receipt) => ({
              publishingSource: projectPluginPublishingSource(record, receipt, { kind: 'invalid' }),
              installationSource: projectPluginInstallationSource(record, receipt, { kind: 'invalid' }),
            }),
            isCurrent: () => false,
          };
        }
      },
      canResumePendingResidentOffline: (ghostId) => getNamespaceMigrationHost().canResumePendingResidentOffline(ghostId),
      onResumePendingResidentOffline: (ghost) => {
        if (!isGhostAvailableForActiveSession(installedGhostStoragePart(ghost))) return;
        getNamespaceMigrationHost().rememberOfflineResident(ghost.manifest.id);
        spawnIfResident(ghost, true);
      },
      preparePendingResidentForMigration: (ghostId) =>
        getNamespaceMigrationHost().preparePendingResidentForMigration(ghostId),
      onPendingResidentMigrationDeferred: (ghostId) =>
        getNamespaceMigrationHost().schedulePendingResidentMigrationRetry(ghostId),
      onPendingResidentMigrationSettled: (ghostId, committed) =>
        getNamespaceMigrationHost().onPendingResidentMigrationSettled(ghostId, committed),
      beforeNamespaceCommit: (ghostId, namespace) => {
        const marketLedger = getPluginMarketLedger();
        if (!marketLedger.stampNamespaceIfAbsent(ghostId, namespace) &&
            marketLedger.hasInstalledRecordForGhostId(ghostId)) {
          throw new Error('Plugin market namespace migration could not stamp the installed record');
        }
      },
      onNamespaceCommitted: (ghostId, namespace) => {
        notifyHostRosterChanged('namespace-migration', [ghostId], getActiveAppSession().dataOwnerId);
        revokeLegacyGhostProtocolPartition(ghostId);
        getNamespaceMigrationHost().forgetOfflineResident(ghostId);
        getNamespaceMigrationHost().clearPendingResidentMigrationRetry(ghostId);
        const ownerKey = activeOwnerScopeKey();
        queueMicrotask(() => {
          if (activeOwnerScopeKey() !== ownerKey) return;
          const ghost = managerSingleton?.list().find((candidate) =>
            candidate.manifest.id === ghostId && candidate.namespace === namespace &&
            candidate.namespaceState !== 'pending');
          if (ghost) spawnIfResident(ghost);
        });
      },
      onArchiveSourceState: async (fromPart, archivePart) => {
        assertGhostRelocationDbReady();
        const releaseMutation = beginGhostMutation(captureGhostMutationOwner());
        try {
          await relocateGhostUserData(fromPart, archivePart);
        } finally {
          releaseMutation();
        }
      },
      onCommittedSourceArchive: async (archivePart) => {
        assertGhostRelocationDbReady();
        const owner = captureGhostMutationOwner();
        const releaseMutation = beginGhostMutation(owner);
        try {
          if (!isSameGhostMutationOwner(owner)) throw new Error('Ghost archive cleanup owner changed');
          if (!archivedPluginPageActivityCleaner) {
            throw new Error('Plugin task storage is not ready for archived page cleanup');
          }
          await archivedPluginPageActivityCleaner(archivePart);
        } finally {
          releaseMutation();
        }
      },
      onUninstallSourceState: async (fromPart, context) => {
        const owner = captureGhostMutationOwner();
        const releaseMutation = beginGhostMutation(owner);
        const assertCurrent = () => {
          if (!isSameGhostMutationOwner(owner)) throw new Error('Plugin uninstall owner changed');
          context.assertCurrent();
        };
        try {
          await withActiveOwnerGhostOauthMutationLock(fromPart, assertCurrent);
          assertCurrent();
          await relocateGhostAccountReuseReferences(fromPart, null);
          assertCurrent();
          const complete = !context.cleanupPrivateState || await cleanupUninstalledGhostData(fromPart, assertCurrent);
          assertCurrent();
          await revokeUninstalledPluginImBindings(fromPart, assertCurrent);
          clearPluginImPairingCandidates(fromPart);
          return complete;
        } finally { releaseMutation(); }
      },
      isTrustedBundledSource,
      recordBuiltinTombstone: (id) => recordBuiltinTombstone(brainRootDir(), id, log),
      clearBuiltinTombstone: (id) => clearBuiltinTombstone(brainRootDir(), id, log),
      log,
    });
    getGhostSetupManifestTracker().seed(managerSingleton.list());
  }
  return managerSingleton;
}

function loadGhostTrustRegistry(): GhostTrustRegistry {
  const trustPath = app.isPackaged
    ? path.join(process.resourcesPath, 'ghost-trust.json')
    : path.join(app.getAppPath(), 'resources', 'ghost-trust.json');
  try {
    const raw = JSON.parse(fs.readFileSync(trustPath, 'utf8')) as Record<string, unknown>;
    const readKeys = (value: unknown): NonNullable<GhostTrustRegistry['publishers']> => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      const out: NonNullable<GhostTrustRegistry['publishers']> = {};
      for (const [keyId, entry] of Object.entries(value as Record<string, unknown>)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const item = entry as Record<string, unknown>;
        if (typeof item.name !== 'string' || typeof item.publicKey !== 'string') continue;
        out[keyId] = { name: item.name, publicKey: item.publicKey };
      }
      return out;
    };
    return {
      publishers: readKeys(raw.publishers),
      reviewers: readKeys(raw.reviewers),
    };
  } catch (err) {
    log.warn('ghost trust registry unavailable; signed publishers stay unverified', {
      trustPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

let runtimeSingleton: GhostRuntime | null = null;

type ActivePluginUsageService = NonNullable<ReturnType<typeof currentPluginUsageService>>;

function createPluginUsageObserver(
  service: ActivePluginUsageService,
  handle: PluginUsageHandle,
  id: string,
  revision: string,
  source: { operation?: string; sessionId?: string; origin?: PluginUsageSource },
  check?: () => void,
) {
  return {
    isCurrent: () => {
      const current = service.captureBound(id, revision);
      return current?.subjectId === handle.subjectId && current.historyGeneration === handle.historyGeneration;
    },
    accepted: (callId: string, kind: PluginUsageEntryKind, at: number) =>
      service.accept(handle, callId, source.operation ?? kind, source.sessionId ?? null, at, kind,
        undefined, source.origin, kind === 'tool', check),
    settled: (callId: string, outcome: PluginUsageOutcome) =>
      service.settle(handle, callId, outcome),
  };
}

type ApprovedUsageGhostTarget = Pick<InstalledGhost, 'dir' | 'manifest' | 'namespaceState' | 'namespace'> & {
  instanceKey?: string;
  approval: { state: 'approved'; revision: string };
};

function readApprovedEnabledUsageTarget(id: string): ApprovedUsageGhostTarget | null {
  if (isAppSessionBoundaryPending()) return null;
  const manager = getGhostManager();
  if (
    typeof manager.readInstalledInstanceTarget === 'function' &&
    typeof manager.readApprovedInstallReceipt === 'function'
  ) {
    const target = manager.readInstalledInstanceTarget(id);
    if (target) {
      if (findFeatureRetirement(target.manifest) || hasDisabledMarker(target.dir)) return null;
      const receipt = manager.readApprovedInstallReceipt(id, target.approval.revision);
      if (!receipt?.enabled) return null;
      if (!isGhostAvailableForActiveSession(installedGhostStoragePart(target))) return null;
      return target;
    }
  }
  const ghost = findGhostForInstanceId(id);
  if (!ghost?.enabled || ghost.approval.state !== 'approved') return null;
  return ghost as ApprovedUsageGhostTarget;
}

function invocationScopeFor(
  id: string,
  revision: string,
  owner = getActiveDataOwnerPushStamp(),
): string {
  return JSON.stringify([activeOwnerScopeKey(), owner.ownerGeneration, getCurrentDbClientSnapshot()?.clientEpoch,
    revision, invocationRuntimeGenerations.get(id) ?? 0]);
}

function observePluginUsageForTarget(
  id: string,
  target: ApprovedUsageGhostTarget,
  owner: ReturnType<typeof getActiveDataOwnerPushStamp>,
  source: InvocationSource,
): PluginInvocationObserver | null {
  const service = currentPluginUsageService();
  if (!service) return null;
  const revision = target.approval.revision;
  const existing = service.captureBound(id, revision);
  const check = currentPluginInteractionGuard();
  if (existing) return createPluginUsageObserver(service, existing, id, revision, source, check);

  type QueuedUsage = { kind: 'accepted'; callId: string; eventKind: PluginUsageEntryKind; at: number; admission: number | null }
    | { kind: 'settled'; callId: string; outcome: PluginUsageOutcome };
  const queued: QueuedUsage[] = [];
  let handle: PluginUsageHandle | null = null;
  let failed = false;
  const flush = () => {
    if (!handle) return;
    const current = handle;
    for (const event of queued.splice(0)) {
      try {
        if (event.kind === 'accepted')
          service.accept(current, event.callId, source.operation ?? event.eventKind,
            source.sessionId ?? null, event.at, event.eventKind, event.admission, source.origin, event.eventKind === 'tool', check);
        else service.settle(current, event.callId, event.outcome);
      } catch { }
    }
  };
  const candidate = source.context as InstalledGhost | undefined;
  const matchedCandidate = candidate &&
    candidate.enabled &&
    candidate.approval.state === 'approved' &&
    candidate.approval.revision === revision &&
    candidate.dir === target.dir &&
    installedGhostStoragePart(candidate) === id
    ? candidate
    : null;
  void (async () => {
    const fullGhost = matchedCandidate ?? findGhostForInstanceId(id);
    if (!fullGhost?.enabled || fullGhost.approval.state !== 'approved' || fullGhost.approval.revision !== revision) {
      failed = true;
      queued.length = 0;
      return;
    }
    const identity = readPluginUsageIdentity(fullGhost);
    if (!identity) { failed = true; queued.length = 0; return; }
    const bound = await service.ensure(identity, check);
    if (!bound) { failed = true; queued.length = 0; return; }
    handle = bound;
    flush();
  })().catch(() => { failed = true; queued.length = 0; });
  return {
    isCurrent: () => {
      if (handle) {
        const current = service.captureBound(id, revision);
        return current?.subjectId === handle.subjectId &&
          current.historyGeneration === handle.historyGeneration;
      }
      const currentOwner = getActiveDataOwnerPushStamp();
      const currentTarget = readApprovedEnabledUsageTarget(id);
      return currentOwner.dataOwnerId === owner.dataOwnerId &&
        currentOwner.ownerGeneration === owner.ownerGeneration &&
        currentTarget !== null &&
        currentTarget.approval.revision === revision;
    },
    accepted: (callId, kind, at) => {
      if (failed) return;
      queued.push({ kind: 'accepted', callId, eventKind: kind, at, admission: service.captureReporting() });
      flush();
    },
    settled: (callId, outcome) => {
      if (failed) return;
      queued.push({ kind: 'settled', callId, outcome });
      flush();
    },
  };
}

const invocationRuntimeGenerations = new Map<string, number>();
const pluginInvocations = new PluginInvocations({
  scope: id => {
    const target = readApprovedEnabledUsageTarget(id);
    return target ? invocationScopeFor(id, target.approval.revision) : null;
  },
  resolve: id => {
    const target = readApprovedEnabledUsageTarget(id);
    if (!target) return null;
    const owner = getActiveDataOwnerPushStamp();
    return {
      scope: invocationScopeFor(id, target.approval.revision, owner),
      observe: source => observePluginUsageForTarget(id, target, owner, source),
    };
  },
  observe: (id, source) => {
    const target = readApprovedEnabledUsageTarget(id);
    if (!target) return null;
    return observePluginUsageForTarget(id, target, getActiveDataOwnerPushStamp(), source);
  },
});

export function preparePluginInvocation(id: string, operationId: string, parentId?: string,
  operation?: string, sessionId?: string): string {
  try {
    return pluginInvocations.begin(id, 'execution', { id: operationId, parentId, operation, sessionId }).id;
  } catch {
    if (parentId !== undefined) throw Object.assign(new Error('INVALID_INVOCATION'), { code: 'INVALID_INVOCATION' });
    log.warn('plugin invocation bookkeeping unavailable');
    return operationId;
  }
}

export function acceptPluginInvocation(id: string, invocationId: string): void {
  try { pluginInvocations.acceptIdentity(id, invocationId); }
  catch { log.warn('plugin invocation acceptance bookkeeping unavailable'); }
}

export function recordAcceptedPluginUsage(
  id: string, kind: PluginUsageEntryKind, origin: PluginUsageSource, sessionId?: string | null, eventId?: string,
): void {
  try {
    pluginInvocations.recordAccepted(id, kind, { id: eventId, origin, sessionId: sessionId ?? undefined });
  } catch { }
}

function findGhostForUsageInstance(id: string): (ApprovedUsageGhostTarget & { enabled: true }) | null {
  const target = readApprovedEnabledUsageTarget(id);
  return target && installedGhostStoragePart(target) === id ? { ...target, enabled: true } : null;
}

export function observePluginEngineTurn(id: string, sessionId?: string): ((source: PluginUsageSource) => void) | undefined {
  const owner = getActiveDataOwnerPushStamp();
  const ghost = findGhostForUsageInstance(id);
  if (!ghost?.enabled || ghost.approval.state !== 'approved') return undefined;
  const revision = ghost.approval.revision;
  return source => {
    if (isAppSessionBoundaryPending() || !isGhostOwnerStampCurrent(owner)) return;
    const active = findGhostForUsageInstance(id);
    if (active?.approval.state !== 'approved' || active.approval.revision !== revision) return;
    recordAcceptedPluginUsage(id, 'engine-turn', source, sessionId);
  };
}

const pluginRetirement = new PluginRetirement({
  scopeOwner: () => isAppSessionBoundaryPending() ? null : JSON.stringify([activeOwnerScopeKey(), getActiveDataOwnerPushStamp().ownerGeneration]),
  identity: id => {
    const facts = managerSingleton?.readInstalledInstanceTarget(id);
    const target = facts === undefined ? managerSingleton?.findInstalledInstance(id) : facts;
    if (isAppSessionBoundaryPending() || target?.approval.state !== 'approved') return null;
    return { owner: JSON.stringify([activeOwnerScopeKey(), getActiveDataOwnerPushStamp().ownerGeneration]), revision: target.approval.revision };
  },
  invalidate: id => {
    getGhostGrantConfirmBridge()?.invalidate(id);
    getGhostConfirmDialogBridge()?.invalidate(id);
    getGhostFormDialogBridge()?.invalidate(id);
    mobilePluginPages?.invalidateConfirmations(id);
  },
  revoke: async (id, reason, wait) => {
    runtimeSingleton?.stop(id);
    await nodeRuntimeBrokerSingleton?.stopAndWait(id, reason, wait);
  },
});

function disposePluginRuntimeHostServices(
  id: string,
  options?: { preserveLiveScreenListBackoff?: boolean },
): void {
  getGhostGrantConfirmBridge()?.invalidate(id);
  getGhostConfirmDialogBridge()?.invalidate(id);
  getGhostFormDialogBridge()?.invalidate(id);
  mobilePluginPages?.invalidateConfirmations(id);
  networkSlotSingleton?.disposeGhost(id);
  fsSlotSingleton?.disposePlugin(id);
  liveScreenHostSingleton?.clearPlugin(id, {
    preserveListBackoff: options?.preserveLiveScreenListBackoff,
  });
  getDesktopHostTerminalService(false)?.disposePlugin(id);
  disposePluginHostTools(id);
}

let ghostIdleReaperSingleton: GhostIdleReaper | null = null;
function getGhostIdleReaper(): GhostIdleReaper {
  return (ghostIdleReaperSingleton ??= new GhostIdleReaper({
    listRuntimeStates: () => runtimeSingleton?.listStates() ?? {},
    getGhost: findGhostForInstanceId,
    stopRuntime: (id) => { runtimeSingleton?.stop(id); },
    isEventSubscribed: (id) => subscribedEventPluginIds().has(id),
    hasActivePanel: (id) => panelGuestRegistrySingleton?.hasActiveHolderForInstance(id) === true,
    isBusy: (id) =>
      hasPendingGhostCalls(id) ||
      hasAdditionalGhostActivity(id) ||
      hasRunningGhostErrand(id) ||
      hasRunningGhostCindyWork(id),
    getLastActivityAt: getGhostLastActivityAt,
    log,
  }));
}

export function getGhostRuntime(): GhostRuntime {
  if (!runtimeSingleton) {
    runtimeSingleton = new GhostRuntime({
      adapter: electronSandboxAdapter,
      log,
      startBlockedReason: (id) => {
        const key = isValidPluginInstallRelId(id) ? pluginInstallStoragePart(id) : id;
        return embeddedPluginRuntimeBlockedReason(isHostClientMode())
          ?? libraryRestartRequiredReason(key)
          ?? pluginRetirement.admit(key);
      },
      onFused: (id) => log.warn('ghost fused after repeated crashes', { id }),
      onStateChanged: (id, state) => {
        const storagePart = isValidPluginInstallRelId(id) ? pluginInstallStoragePart(id) : id;
        log.info('ghost runtime state', { id, state });
        getGhostIdleReaper().onRuntimeStateChanged(storagePart, state);
        if (state === 'running') noteGhostRuntimeActivity(storagePart);
        if (['off', 'stopping', 'crashed', 'fused'].includes(state)) {
          hostToolPollGuardSingleton?.clearPlugin(storagePart);
          pluginDeviceSync.invalidate(storagePart);
          pluginLiveScreenViews.invalidate(storagePart);
          releasePluginUiRegions(storagePart);
          releasePluginAppearance(storagePart);
        }
        getGhostPipeDispatcher().onRuntimeState(storagePart, state);
        runtimePluginHost.onRuntimeState(storagePart, state);
        if (state !== 'running') {
          if (state !== 'starting') {
            disposePluginRuntimeHostServices(storagePart, { preserveLiveScreenListBackoff: true });
          }
          modelPickerSingleton?.cancel(storagePart);
          pluginInvocations.invalidate(storagePart);
          invocationRuntimeGenerations.set(storagePart, (invocationRuntimeGenerations.get(storagePart) ?? 0) + 1);
        }
        broadcastGhostRuntimeStates();
      },
    });
  }
  return runtimeSingleton;
}

let primaryChoiceOpen = false;
function getLoadedPluginVersion(ghost: InstalledGhost): string | null {
  return runtimeSingleton?.isRunningInstall(ghost) || nodeRuntimeBrokerSingleton?.isRunningInstall(ghost)
    ? ghost.manifest.version
    : null;
}

export async function observeLoadedPluginVersion(ghost: InstalledGhost, current: () => boolean): Promise<string | null> {
  const resident = ghost.enabled && (ghost.manifest.launch === 'resident' || ghost.manifest.node?.lifecycle === 'resident');
  const deadline = performance.now() + 4_000;
  while (current()) {
    const version = getLoadedPluginVersion(ghost);
    if (version || !resident || performance.now() >= deadline) return version;
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  return null;
}

async function accessPluginAutomationHost(
  ghost: InstalledGhost,
  key: string,
  choice: AutomationHostSelectionChoice | null,
  current: () => boolean,
  confirm: boolean,
) {
    const account = pluginAutomationAccount(key, current);
    let role: AutomationHostChoice;
    try { role = await account.read(); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return { ok: false, errorCode: 'AUTOMATION_SERVICE_PENDING' };
      return { ok: false, errorCode: 'AUTOMATION_HOST_UNAVAILABLE' };
    }
    if (!current()) return { ok: false, errorCode: 'SYNC_OFFLINE' };
    const toHost = (selection: AutomationHostChoice) => ({
      ...selection,
      deviceId: selection.isPrimary ? getDeviceId() : selection.deviceId ?? null,
    });
    const previousHost = choice ? toHost(role) : undefined;
    if (choice) {
      if (choice.revision !== role.revision) return { ok: false, errorCode: 'HOST_CHOICE_CHANGED' };
      const { targetDeviceId, targetDeviceName, clearAnyDevice, useThisDevice, revision } = choice;
      const crossDevice = targetDeviceId !== undefined || clearAnyDevice === true;
      const select = crossDevice
        ? account.prepareCrossDeviceSelection(role, { targetDeviceId, clearAnyDevice })
        : () => account.select(revision, useThisDevice);
      if (!select) return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' };
      const parent = confirm ? getDeepLinkMainWindow() : null;
      if ((confirm && (!parent || parent.isDestroyed())) || primaryChoiceOpen) return { ok: false, errorCode: 'HOST_NOT_READY' };
      primaryChoiceOpen = true;
      try {
        if (confirm && parent) {
          const messageKey = targetDeviceId
            ? 'settings.ghosts.detail.automationHostSelectOther'
            : clearAnyDevice
              ? 'settings.ghosts.detail.automationHostClearCurrent'
              : useThisDevice
                ? 'settings.ghosts.detail.automationHostSelect'
                : 'settings.ghosts.detail.automationHostClear';
          const deviceLabel = targetDeviceName || targetDeviceId?.slice(0, 8) || '';
          const message = t(messageKey).replace(/\{\{(device|name)\}\}/g,
            (_, field: string) => field === 'device' ? deviceLabel : ghost.manifest.name);
          const confirmed = await confirmInWindow(parent, {
            title: message,
            message,
            confirmText: t('commonUi.confirmDialog.confirm'),
            cancelText: t('commonUi.confirmDialog.cancel'),
          });
          if (!confirmed) return { ok: false, errorCode: 'CANCELLED' };
        }
        if (!current()) return { ok: false, errorCode: 'SYNC_OFFLINE' };
        try {
          role = await select();
        } catch (err) {
          const statusCode = (err as { statusCode?: number }).statusCode;
          if (statusCode === 409) return { ok: false, errorCode: 'HOST_CHOICE_CHANGED' };
          if (crossDevice && statusCode === 400) {
            return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' };
          }
          if (targetDeviceId !== undefined && statusCode === 403) {
            return { ok: false, errorCode: 'TARGET_UNAVAILABLE' };
          }
          return { ok: false, errorCode: 'AUTOMATION_HOST_RESULT_UNKNOWN' };
        }
        if (!confirm) {
          try {
            role = await account.read();
            if (!role.isPrimary) return { ok: false, errorCode: 'HOST_CHOICE_CHANGED' };
          } catch { return { ok: false, errorCode: 'AUTOMATION_HOST_RESULT_UNKNOWN' }; }
        }
      } finally { primaryChoiceOpen = false; }
    }
    if (!current()) return { ok: false, errorCode: 'SYNC_OFFLINE' };
    if (getCurrentDbClientUserId() !== getActiveAppSession().dataOwnerId) return { ok: false, errorCode: 'HOST_NOT_READY' };
    const schedules = localDbSchema.schedules;
    const rows = await getDbClient().drizzle.select({ id: schedules.id, name: schedules.name, status: schedules.status })
      .from(schedules).where(eq(schedules.primaryHostKey, key));
    const localSchedule = rows.some(r => r.status === 'active') ? 'active' : rows.some(r => r.status === 'paused') ? 'paused' : rows.length ? 'expired' : 'none';
    return { ok: true, ...toHost(role), localSchedule,
      ...(!confirm ? { schedules: rows, ...(previousHost ? { previousHost } : {}) } : {}) };
}

export async function executeAgentPluginOperation(
  ghost: InstalledGhost,
  operation: AgentPluginOperation,
  current: () => boolean,
  callSettingsTool?: Parameters<typeof executePluginSettings>[3],
): Promise<Record<string, unknown>> {
  const instanceId = installedGhostStoragePart(ghost);
  const approval = ghostInstallApprovalToken(ghost.approval);
  if (!current()) return { ok: false, errorCode: 'PERMISSION_DENIED' };
  if (operation.kind === 'inspect') {
    const stillInstalled = () => {
      if (!current()) return false;
      const latest = findGhostForInstanceId(instanceId);
      return Boolean(latest && latest.manifest.version === ghost.manifest.version &&
        ghostInstallApprovalToken(latest.approval) === approval);
    };
    const loadedVersion = operation.observeRuntime
      ? await observeLoadedPluginVersion(ghost, stillInstalled)
      : getLoadedPluginVersion(ghost);
    if (!stillInstalled()) return { ok: false, errorCode: 'PRECONDITION_FAILED' };
    return { ok: true, installed_version: ghost.manifest.version, loaded_version: loadedVersion };
  }
  const authorized = () => {
    if (!current()) return false;
    const latest = findGhostForInstanceId(instanceId);
    return Boolean(latest?.enabled && latest.approval.state === 'approved' &&
      ghostInstallApprovalToken(latest.approval) === approval && isGhostAvailableForActiveSession(instanceId));
  };
  if (!authorized()) return { ok: false, errorCode: 'PLUGIN_UNAVAILABLE' };
  if (operation.kind === 'settings') {
    return executePluginSettings(ghost, operation.operation, authorized,
      callSettingsTool ?? (request => getGhostPipeDispatcher().callGhostTool(request)));
  }
  if (ghost.namespaceState !== 'confirmed' || ghost.namespace === undefined ||
      ghost.manifest.deviceSync !== true || !supportsPluginAutomationHost(ghost)) {
    return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' };
  }
  return accessPluginAutomationHost(ghost, pluginAutomationHostKey(ghost.namespace, ghost.manifest.id),
    operation.operation.action === 'select' ? { revision: operation.operation.revision, useThisDevice: true } : null,
    authorized, false);
}

export const pluginDeviceSync = new PluginDeviceSync({
  automationHost: (ghost, key, choice, current) => accessPluginAutomationHost(ghost, key, choice, current, true),
  scope: activeOwnerScopeKey,
  keys: deviceSyncKeyStore,
  getGhost: findGhostForInstanceId,
  listGhosts: () => getGhostManager().list(),
  log: { warn: (message, meta) => log.warn(message, meta) },
  deliver: async (ghost, message, isCurrent) => {
    if (!isCurrent()) return false;
    const scope = activeOwnerScopeKey();
    const id = installedGhostStoragePart(ghost);
    const runtime = getGhostRuntime();
    const started = await runtime.spawn(ghost);
    if (!started.ok || !await runtime.waitUntilRunning(id)) return false;
    return started.ok && isCurrent() && scope === activeOwnerScopeKey() &&
      ghostInstallApprovalToken(findGhostForInstanceId(id)?.approval) === ghostInstallApprovalToken(ghost.approval) && sendToGhostLogic(id, message);
  },
});

export const pluginLiveScreenViews = new PluginLiveScreenViews({
  available: () => getAppCapabilities().canUseDeviceLink && !isAppSessionBoundaryPending(),
  identity: (instance) => {
    const ghost = findGhostForInstanceId(instance);
    return ghost && ghost.enabled && ghost.manifest.liveScreen === true && ghost.manifest.node
      ? pluginStoragePart(installedGhostLogicalIdentity(ghost)) : null;
  },
});

let dispatcherSingleton: GhostPipeDispatcher | null = null;

export function getPendingGhostCallLookup(): PendingGhostCallLookup | null {
  return composePendingGhostCallLookup(
    dispatcherSingleton,
    nodeRuntimeBrokerSingleton,
    runtimePluginHost,
    [
      networkSlotSingleton,
      fsSlotSingleton,
      pluginDownloads,
      errandSlotSingleton,
      agentSlotSingleton,
      cindySlotSingleton,
      getDesktopHostTerminalService(false),
      sharedGuestPipeInflight,
      pluginCompanionHub,
    ],
  );
}

export function getPendingGhostCallSessionIds(pluginId: string, callId?: string): string[] {
  if (!dispatcherSingleton) return [];
  return resolvePendingGhostCallSessionIds(pluginId, callId, {
    pendingCallSessionIdFor: (id, cid) => dispatcherSingleton!.pendingCallSessionIdFor(id, cid),
    pendingCallSessionIdsFor: (id) => dispatcherSingleton!.pendingCallSessionIdsFor(id),
    hasActiveUserGesture: (id) => errandSlotSingleton?.hasActiveUserGesture(id) === true,
    isSessionCardActionBusy: (sid) => sessionActivityTrackerSingleton?.isSessionBusy(sid) === true,
  });
}

export function getGhostPipeDispatcher(): GhostPipeDispatcher {
  if (!dispatcherSingleton) {
    dispatcherSingleton = new GhostPipeDispatcher({
      getGhost: findGhostForInstanceId,
      ownerScope: ghostOwnerScope,
      runtimeStateOf: (id) => getGhostRuntime().stateOf(id),
      spawn: (ghost) => getGhostRuntime().spawnForTool(ghost),
      sendToGhost: (ghostId, payload) => sendToGhostLogic(ghostId, payload),
      onActivity: noteGhostInteractiveActivity,
      prepareUsage: (ghost, callId, toolName, sessionId) => {
        const invocation = pluginInvocations.begin(installedGhostStoragePart(ghost), 'tool',
          { id: callId, operation: toolName, sessionId, context: ghost });
        return {
          accepted: () => pluginInvocations.accept(invocation),
          settled: outcome => pluginInvocations.settle(invocation, outcome),
        };
      },
      log,
    });
  }
  return dispatcherSingleton;
}

const ghostLastActivityAt = new Map<string, number>();
const ghostLastInteractiveActivityAt = new Map<string, number>();
const ghostLastAutonomousActivityAt = new Map<string, number>();

export function noteGhostRuntimeActivity(ghostId: string, at = Date.now()): void {
  const prev = ghostLastActivityAt.get(ghostId) ?? 0;
  if (at >= prev) ghostLastActivityAt.set(ghostId, at);
}

export function noteGhostInteractiveActivity(ghostId: string, at = Date.now()): void {
  noteGhostRuntimeActivity(ghostId, at);
  const prev = ghostLastInteractiveActivityAt.get(ghostId) ?? 0;
  if (at >= prev) ghostLastInteractiveActivityAt.set(ghostId, at);
  liveScreenHostSingleton?.resetListBackoff(ghostId);
}

export function noteGhostAutonomousActivity(ghostId: string, at = Date.now()): void {
  noteGhostRuntimeActivity(ghostId, at);
  const prev = ghostLastAutonomousActivityAt.get(ghostId) ?? 0;
  if (at >= prev) ghostLastAutonomousActivityAt.set(ghostId, at);
}

export function getGhostLastActivityAt(ghostId: string): number | null {
  return ghostLastActivityAt.get(ghostId) ?? null;
}

export function getGhostLastUpgradeActivityAt(ghostId: string): number | null {
  return ghostLastInteractiveActivityAt.get(ghostId) ?? null;
}

export function getGhostLastAutonomousActivityAt(ghostId: string): number | null {
  return ghostLastAutonomousActivityAt.get(ghostId) ?? null;
}

onPluginEngineTurnActivity((ghostId) => {
  noteGhostInteractiveActivity(ghostId);
});

export function hasAdditionalGhostActivity(ghostId: string): boolean {
  return (
    (inFlightHostToolCalls.get(ghostId) ?? 0) > 0 ||
    fsSlotSingleton?.hasInFlightRequests(ghostId) === true ||
    networkSlotSingleton?.hasInFlightRequests(ghostId) === true ||
    isGhostHandoffBusy(ghostId) ||
    sessionActivityTrackerSingleton?.hasActivityForRuntime(ghostId) === true ||
    nodeRuntimeBrokerSingleton?.hasPendingRequestsFor(ghostId) === true ||
    hasActivePluginAppInstance(ghostId) ||
    liveScreenHostSingleton?.hasActiveScreenFor(ghostId) === true ||
    pluginLiveScreenViews.hasActiveViewsFor(ghostId)
  );
}

export function hasPendingGhostCalls(ghostId: string): boolean {
  return getGhostPipeDispatcher().hasPendingCallsFor(ghostId);
}

let agentSlotSingleton: GhostAgentSlot | null = null;

export function getGhostAgentSlot(): GhostAgentSlot {
  if (!agentSlotSingleton) {
    agentSlotSingleton = new GhostAgentSlot({
      getGhost: findGhostForInstanceId,
      isSharedGuestCall: (ghostId) =>
        isPluginHostToolSharedGuestCaller(ghostId, undefined, getPendingGhostCallLookup(), isSharedGuestTurnActive),
      getOwnerScopeKey: activeOwnerScopeKey,
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      log,
    });
  }
  return agentSlotSingleton;
}

export function setGhostAgentTurnRunner(runner: GhostAgentTurnRunner | null): void {
  getGhostAgentSlot().setRunner(runner);
}

const ghostAgentModelsCache = createGhostAgentModelsCache({ accessRevision: id => ghostPeerAccessRevision?.(id) });
let listGhostAgentLocations: (() => Promise<GhostAgentLocationsReadResult>) | null = null;
let ghostPeerAccessRevision: ((deviceId?: string) => string) | undefined;
let readGhostAgentRemoteViews: ((agentDeviceId: string) => Promise<ProviderView[]>) | null = null;
let readGhostAgentRemotePluginEngines: ((agentDeviceId: string) => Promise<readonly PluginEngineView[]>) | null = null;
let readGhostAgentRemoteStatus: RemotePluginRouteAgentStatus | null = null;

export function setGhostAgentModelLocationSources(sources: {
  peerAccessRevision: (deviceId?: string) => string;
  listLocations: () => Promise<GhostAgentLocationsReadResult>;
  readRemoteViews: (agentDeviceId: string) => Promise<ProviderView[]>;
  readRemotePluginEngines?: (agentDeviceId: string) => Promise<readonly PluginEngineView[]>;
  readRemoteStatus?: RemotePluginRouteAgentStatus;
} | null): void {
  listGhostAgentLocations = sources?.listLocations ?? null;
  ghostPeerAccessRevision = sources?.peerAccessRevision;
  readGhostAgentRemoteViews = sources?.readRemoteViews ?? null;
  readGhostAgentRemotePluginEngines = sources?.readRemotePluginEngines ?? null;
  readGhostAgentRemoteStatus = sources?.readRemoteStatus ?? null;
}

export function setGhostSessionRevealer(reveal: ((sessionId: string) => void) | null): void {
  getGhostAgentSlot().setRevealSession(reveal);
  getGhostErrandSlot().setRevealSession(reveal);
  getGhostTaskViewSlot().setRevealSession(reveal);
}

const pluginTargetSlot = new PluginTargetSlot();
export function setPluginTargetAdapter(adapter: PluginTargetAdapter): void { pluginTargetSlot.adapter = adapter; }
let pluginObserveAdapter: PluginObserveAdapter | null = null;
export function setPluginObserveAdapter(adapter: PluginObserveAdapter | null): void { pluginObserveAdapter = adapter; }
let pluginCompanionAdapter: PluginCompanionAdapter | null = null;
let pluginCompanionHub: CompanionWatchHub | null = null;
export function setPluginCompanionAdapter(adapter: PluginCompanionAdapter | null): CompanionWatchHub | null {
  pluginCompanionHub?.dispose();
  pluginCompanionAdapter = adapter;
  pluginCompanionHub = adapter ? createCompanionWatchHub({
    send: sendToGhostLogic,
    approved: id => hasPluginCompanionsApproval(findGhostForInstanceId(id)),
    ownerScopeKey: activeOwnerScopeKey,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
  }) : null;
  return pluginCompanionHub;
}
export async function assertPluginTargetQueuedDelivery(taskId: string, clientId: string): Promise<void> {
  await pluginTargetSlot.assertQueuedDelivery(taskId, clientId);
}

let pluginTaskHandler: PluginTaskHandler | null = null;
export function setPluginTaskHandler(handler: PluginTaskHandler | null): void { pluginTaskHandler = handler; }
let pluginTaskUninstaller: ((pluginId: string, remove: () => Promise<void>, sourceKey?: string) => Promise<void>) | null = null;
export function setPluginTaskUninstaller(handler: typeof pluginTaskUninstaller): void { pluginTaskUninstaller = handler; }
let pluginPageActivityCleaner: ((pluginId: string, sourceKey: string) => Promise<void>) | null = null;
export function setPluginPageActivityCleaner(handler: typeof pluginPageActivityCleaner): void { pluginPageActivityCleaner = handler; }
let archivedPluginPageActivityCleaner: ((archivePluginId: string) => Promise<void>) | null = null;
export function setArchivedPluginPageActivityCleaner(handler: typeof archivedPluginPageActivityCleaner): void {
  archivedPluginPageActivityCleaner = handler;
  if (handler && pluginTaskRelocator) {
    void managerSingleton?.retryInterruptedMutationsAfterDbReady().catch((error) => {
      log.warn('ghost mutation recovery after archived page cleaner readiness failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}
let pluginTaskRelocator: ((from: string, to: string) => Promise<void>) | null = null;
export function setPluginTaskRelocator(handler: typeof pluginTaskRelocator): void {
  pluginTaskRelocator = handler;
  if (handler) {
    void managerSingleton?.retryInterruptedMutationsAfterDbReady().catch((error) => {
      log.warn('ghost mutation recovery after task storage readiness failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

export function pluginTaskAuthorizationRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return ghost?.enabled && ghost.manifest.agent?.tasks && ghost.approval.state === 'approved'
    ? ghost.approval.revision : null;
}

export function pluginTargetAuthorizationRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return hasPluginTargetApproval(ghost) ? pluginTaskAuthorizationRevision(id) : null;
}

function pluginObserveAuthorizationRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return hasPluginObserveApproval(ghost) ? ghostInstallApprovalToken(ghost?.approval) : null;
}

function pluginCompanionAuthorizationRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return hasPluginCompanionsApproval(ghost) ? ghostInstallApprovalToken(ghost?.approval) : null;
}

export function pluginDelegationAuthorizationRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return hasPluginDelegationApproval(ghost) ? pluginTaskAuthorizationRevision(id) : null;
}

export function getPluginTaskDefaults(id: string) {
  const ghost = findGhostForInstanceId(id);
  return ghost && ghost.manifest.showTaskPreferences !== false ? readPluginTaskConfig(id) : undefined;
}

export function isPluginTaskAuthorized(id: string): boolean {
  const ghost = findGhostForInstanceId(id);
  return hasPluginTaskApproval(ghost);
}

let errandSlotSingleton: GhostErrandSlot | null = null;

export function getPluginTaskSourceSessionId(ghostId: string, callId?: string): string | undefined {
  if (!callId) return undefined;
  const call = getGhostCardService().inFlightCallInfoOf(callId);
  return call?.ghostId === ghostId && !call.remoteHostId ? call.sessionId ?? undefined : undefined;
}

export function getGhostErrandSlot(): GhostErrandSlot {
  if (!errandSlotSingleton) {
    errandSlotSingleton = new GhostErrandSlot({
      resolveSourceSessionId: getPluginTaskSourceSessionId,
      isSharedGuestCall: (ghostId, callId) =>
        isPluginHostToolSharedGuestCaller(ghostId, callId, getPendingGhostCallLookup(), isSharedGuestTurnActive),
      getOwnerScopeKey: activeOwnerScopeKey,
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      getGhost: findGhostForInstanceId,
      holdPipeCall: (ghostId, callId, budgetMs) =>
        getGhostPipeDispatcher().holdCall(ghostId, callId, budgetMs),
      releasePipeCall: (ghostId, callId) => getGhostPipeDispatcher().releaseCall(ghostId, callId),
      consumeUserActionToken: (token, ghostId) =>
        getGhostAgentSlot().consumeUserActionToken(token, ghostId),
      log,
    });
  }
  return errandSlotSingleton;
}

export function hasRunningGhostErrand(ghostId: string): boolean {
  return getGhostErrandSlot().hasActiveErrandFor(ghostId);
}

export function hasRunningGhostCindyWork(ghostId: string): boolean {
  return getGhostCindySlot().hasInflightWorkFor(ghostId);
}

export function setGhostErrandRunner(runner: GhostErrandRunner | null): void {
  getGhostErrandSlot().setRunner(runner);
}

export function setGhostDispatchedSessionActiveChecker(
  check: ((sessionId: string) => boolean) | null,
): void {
  getGhostErrandSlot().setDispatchedSessionActiveChecker(check);
  getGhostAgentSlot().setDispatchedSessionActiveChecker(check);
}

export function noteGhostUserGesture(ghostId: string): void {
  noteGhostInteractiveActivity(ghostId);
  getGhostErrandSlot().noteUserGesture(ghostId);
}

export function getInstalledGhostName(id: string): string | null {
  return findGhostForInstanceId(id)?.manifest.name ?? null;
}

export function getPluginTaskInstallRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return hasPluginTaskApproval(ghost) ? ghostInstallApprovalToken(ghost?.approval) : null;
}

let nodeRuntimeBrokerSingleton: GhostNodeRuntimeBroker | null = null;
let nodeRuntimeStartAttemptContextReader: (() => NodeRuntimeStartAttemptContext) | null = null;
const nodeRuntimeAppRunId = (() => {
  try {
    return randomUUID().replaceAll('-', '');
  } catch {
    return 'unknown';
  }
})();

export function setGhostNodeRuntimeStartAttemptContextReader(
  reader: (() => NodeRuntimeStartAttemptContext) | null,
): void {
  nodeRuntimeStartAttemptContextReader = reader;
}

function resetNodeRuntimeBrokerForAccountBoundary(): void {
  const broker = nodeRuntimeBrokerSingleton;
  if (!broker) return;
  broker.destroyAll();
  if (nodeRuntimeBrokerSingleton === broker) nodeRuntimeBrokerSingleton = null;
}

export function peekLivePluginHarnessPids(): number[] {
  return nodeRuntimeBrokerSingleton ? nodeRuntimeBrokerSingleton.listHarnessProcessPids() : [];
}

export function getGhostNodeRuntimeBroker(): GhostNodeRuntimeBroker {
  if (!nodeRuntimeBrokerSingleton) {
    nodeRuntimeBrokerSingleton = new GhostNodeRuntimeBroker({
      getGhost: findGhostForInstanceId,
      onActivity: noteGhostInteractiveActivity,
      onAutonomousActivity: noteGhostAutonomousActivity,
      startBlockedReason: id => libraryRestartRequiredReason(id) ?? pluginRetirement.admit(id),
      onStopSettledLate: (instanceId) => {
        const ghost = findGhostForInstanceId(instanceId);
        if (!ghost) return;
        log.info('plugin processes exited after a timed-out stop; restoring presence', { instanceId });
        spawnIfResident(ghost);
      },
      getCallSignal: (ghostId, callId) =>
        getGhostPipeDispatcher().getPendingCallSignal(ghostId, callId),
      getCallSessionId: (ghostId, callId) =>
        getGhostPipeDispatcher().getPendingCallSessionId(ghostId, callId),
      isSharedGuestCall: (ghostId, callId) =>
        isPluginHostToolSharedGuestCaller(ghostId, callId, getPendingGhostCallLookup(), isSharedGuestTurnActive),
      openSecretInput: (input) => {
        const bridge = getGhostSetupInteractionBridge();
        if (!bridge) throw new Error('NODE_SECRET_INPUT_UNAVAILABLE');
        return requestNodeSecretSetup(
          {
            bridge,
            changeBus: getGhostSetupChangeBus(),
            getManifest: (ghostId) => findGhostForInstanceId(ghostId)?.manifest ?? null,
            secretSaved: ghostSecretSaved,
            storeSecret: storeGhostSecret,
          },
          input,
        );
      },
      openDeviceAuthorization: (input) => {
        const bridge = getGhostSetupInteractionBridge();
        if (!bridge) throw new Error('DEVICE_AUTHORIZATION_UNAVAILABLE');
        return openDeviceAuthorizationCard(input, {
          bridge,
          openExternal: (url) => shell.openExternal(url),
          copy: {
            title: authorizationText('pluginDeviceAuthorization.title'),
            description: authorizationText('pluginDeviceAuthorization.description'),
          },
        });
      },
      openAuthorization: (input) => {
        const bridge = getGhostSetupInteractionBridge();
        if (!bridge) throw new Error('PLUGIN_AUTHORIZATION_UNAVAILABLE');
        return openPluginAuthorizationCard(input, {
          bridge,
          openExternal: (url) => shell.openExternal(url),
          copyDeviceCode: (code) => copyPrivateDeviceCode(clipboard, code),
          copy: {
            title: authorizationText('pluginDeviceAuthorization.title'),
            description: authorizationText('pluginDeviceAuthorization.description'),
          },
        });
      },
      ownerScope: ghostOwnerScope,
      readSecret: (ghostId, secretKey) => readGhostSecret(ghostId, secretKey),
      secretSaved: ghostSecretSaved,
      authenticatedFetch: (ghostId, request, authorization, assertCurrent, signal) =>
        getGhostNetworkSlot().handleAuthenticatedNodeFetch(ghostId, request, authorization, assertCurrent, signal),
      hostToolRequest: requestPluginHostToolCall,
      onStopped: (id) => disposePluginRuntimeHostServices(id),
      networkRequest: (id, request) => request.op === 'fetch'
        ? getGhostNetworkSlot().handleFetchRequest(id, request)
        : getGhostNetworkSlot().handleNetworkRequest(id, request),
      resolveOauthSecret: async (ghostId, secretKey, accountId) => {
        const ghost = findGhostForInstanceId(ghostId);
        const source = ghost
          ? ghost.manifest.network?.secrets?.find(
              (s) => s.key === secretKey,
            )
          : undefined;
        if (source?.source !== 'oauth' || !source.oauth)
          return { ok: false, error: 'INVALID_DECLARATION' };
        return getGhostOauthAccountManager().getNodeAccessToken(
          ghostId,
          secretKey,
          source.oauth,
          accountId,
        );
      },
      sendToGhost: (ghostId, payload) => {
        sendToGhostLogic(ghostId, payload);
      },
      getStartAttemptContext: () =>
        nodeRuntimeStartAttemptContextReader?.() ?? {
          observedMainWindowState: 'unknown',
          observedScreenState: 'unknown',
        },
      appRunId: nodeRuntimeAppRunId,
      log,
    });
  }
  return nodeRuntimeBrokerSingleton;
}

let liveScreenHostSingleton: LiveScreenHost | null = null;

export function getLiveScreenHost(): LiveScreenHost {
  liveScreenHostSingleton ??= new LiveScreenHost({
    plugins: availableGhosts,
    request: (instanceId, method, params, timeoutMs, options) =>
      getGhostNodeRuntimeBroker().handleRequest(
        instanceId,
        {
          type: 'node-request',
          method,
          params,
          timeoutMs,
        },
        options,
      ),
    locale: () => (currentGhostAppContext().context.locale === 'zh-CN' ? 'zh-CN' : 'en'),
    warn: (message, meta) => log.warn(message, meta),
  });
  return liveScreenHostSingleton;
}

export const GHOST_CARD_UPDATED_CHANNEL = 'ghosts:card-updated';

export const GHOST_SESSION_ACTIVITY_CHANNEL = 'ghosts:session-activity';

let sessionActivityTrackerSingleton: GhostSessionActivityTracker | null = null;

export function getGhostSessionActivityTracker(): GhostSessionActivityTracker {
  if (!sessionActivityTrackerSingleton) {
    sessionActivityTrackerSingleton = new GhostSessionActivityTracker({
      broadcast: (sessionId, busy) => {
        broadcastGhostWindowPush(GHOST_SESSION_ACTIVITY_CHANNEL, { sessionId, busy });
      },
      log,
    });
  }
  return sessionActivityTrackerSingleton;
}

let cardServiceSingleton: GhostCardService | null = null;

export function getGhostCardService(): GhostCardService {
  if (!cardServiceSingleton) {
    cardServiceSingleton = new GhostCardService({
      hasCardSlot: (ghostId) => {
        const g = findGhostForPhysicalStoragePart(ghostId);
        return !!g && g.enabled && g.manifest.card !== undefined;
      },
      sanitize: sanitizeGhostCardHtml,
      persist: async (row) => {
        const tracker = getCardActionPendingTracker();
        await persistGhostCardWithRemoteChange(row);
        if (cardActionPendingSingleton?.tracker === tracker && isSameGhostMutationOwner(cardActionPendingSingleton.owner)) {
          tracker.cardUpdated(row.callId, row.html);
        }
      },
      broadcast: (payload) => {
        broadcastGhostWindowPush(GHOST_CARD_UPDATED_CHANNEL, payload);
      },
      onActivity: ({ callId, ghostId, sessionId, state }) =>
        getGhostSessionActivityTracker().noteCardUpdate(callId, sessionId, state, ghostId),
      log,
    });
  }
  return cardServiceSingleton;
}

export const GHOST_CARD_PENDING_CHANNEL = 'ghosts:card-pending';
const cardReplies = createCardReplyOwnership();
let cardActionPendingSingleton: { owner: ActiveAppSession; tracker: CardActionPendingTracker } | null = null;

function clearCardActionPending(): void {
  cardReplies.clear();
  const previous = cardActionPendingSingleton;
  cardActionPendingSingleton = null;
  previous?.tracker.clear();
}

export function getCardActionPendingTracker(): CardActionPendingTracker {
  const owner = getActiveAppSession();
  if (cardActionPendingSingleton && isSameAppSession(cardActionPendingSingleton.owner, owner)) {
    return cardActionPendingSingleton.tracker;
  }
  clearCardActionPending();
  const stamp = getGhostOwnerPushStamp();
  const tracker = new CardActionPendingTracker({
    now: () => Date.now(),
    newClickId: () => randomUUID().replaceAll('-', ''),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    onChange: ({ callId, sessionId, pending }) => {
      if (cardActionPendingSingleton?.tracker !== tracker || !isSameGhostMutationOwner(owner)) return;
      if (!pending) cardReplies.forget(callId);
      broadcastGhostWindowPush(GHOST_CARD_PENDING_CHANNEL, { callId, pending }, stamp);
      notifyGhostCardRemoteChanged(sessionId, callId);
    },
    log,
  });
  cardActionPendingSingleton = { owner, tracker };
  return tracker;
}

const mailRecordsStore = () => createMailDraftRecordStore({
  getRootDir: () => ownerScopedUserDataPath('ghost-mail-records'),
  log,
});

function mailLegacyKvStore(): Pick<GhostKvStore, 'readStrict' | 'write'> {
  const fallback = createGhostKvStore({
    getRootDir: () => ownerScopedUserDataPath('ghost-kv'),
    log,
  });
  return {
    readStrict: (instanceId) => (ghostSetupKvStore ?? fallback).readStrict(instanceId),
    write: (instanceId, value) => (ghostSetupKvStore ?? fallback).write(instanceId, value),
  };
}

let cardActionDispatcherSingleton: GhostCardActionDispatcher | null = null;
let mailCardServiceSingleton: MailCardService | null = null;
function getMailCardService(): MailCardService {
  return mailCardServiceSingleton ??= new MailCardService({
    cards: getGhostCardService(), read: getGhostCard, list: listGhostCardsBySession,
    persist: persistGhostCardWithRemoteChange,
    broadcast: payload => broadcastGhostWindowPush(GHOST_CARD_UPDATED_CHANNEL, payload),
    records: mailRecordsStore(),
    legacyKv: mailLegacyKvStore(),
    log,
  });
}

export function getGhostCardActionDispatcher(): GhostCardActionDispatcher {
  if (!cardActionDispatcherSingleton) {
    cardActionDispatcherSingleton = new GhostCardActionDispatcher({
      resolveLiveInfo: (callId) => getGhostCardService().callInfoOf(callId),
      resolvePersistedCard: async (callId) => {
        const c = await getGhostCard(callId);
        return c ? { ghostId: c.ghostId, sessionId: c.sessionId ?? null, html: c.html } : null;
      },
      reopenForAction: (callId, info) => getGhostCardService().reopenForAction(callId, info),
      getGhost: id => {
        const ghost = findGhostForPhysicalStoragePart(id);
        const target = cardTarget.getStore();
        if (ghost && target && !target.check) {
          const revision = ghostInstallApprovalToken(ghost.approval);
          target.check = () => {
            if (ghostInstallApprovalToken(findGhostForPhysicalStoragePart(id)?.approval) !== revision)
              throwIpcError('PRECONDITION_FAILED', 'Plugin card target changed');
          };
        }
        return ghost;
      },
      isRunning: (id) => {
        const ghost = findGhostForPhysicalStoragePart(id);
        return !!ghost && getGhostRuntime().stateOf(installedGhostStoragePart(ghost)) === 'running';
      },
      wake: async (ghost) => {
        const r = await getGhostRuntime().spawn(ghost);
        if (!r.ok) throw new Error(r.reason);
      },
      sendToGhost: (ghostId, payload) => {
        const ghost = findGhostForPhysicalStoragePart(ghostId);
        if (!ghost || !sendToGhostLogic(installedGhostStoragePart(ghost), payload)) {
          throw new Error('ghost pipe send failed');
        }
        if ('clickId' in payload && typeof payload.clickId === 'string' && 'callId' in payload && typeof payload.callId === 'string') {
          const owner = captureGhostMutationOwner();
          const revision = ghostInstallApprovalToken(ghost.approval);
          const generation = invocationRuntimeGenerations.get(ghostId);
          cardReplies.issued(payload.callId, payload.clickId, () => isSameGhostMutationOwner(owner) &&
            generation === invocationRuntimeGenerations.get(ghostId) &&
            revision === ghostInstallApprovalToken(findGhostForPhysicalStoragePart(ghostId)?.approval));
        }
      },
      issueUserActionToken: (ghostId, sessionId) =>
        getGhostAgentSlot().issueUserActionToken(ghostId, sessionId),
      onDelivered: (ghostId, sessionId) => recordAcceptedPluginUsage(ghostId, 'card-action', 'user', sessionId),
      pickMailAttachment: async (inline, sessionId) => {
        const result = await dialog.showOpenDialog({ properties: ['openFile'],
          ...(inline ? { filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] } : {}) });
        if (result.canceled || !result.filePaths[0]) return null;
        return prepareMailAttachmentSelection(result.filePaths[0], sessionId, inline);
      },
      prepareMailUpload: prepareMailAttachmentUpload,
      get pending() { return getCardActionPendingTracker(); },
      isModelRouteAvailable: isPluginModelRouteAvailableNow,
      onActivityStart: (key, sessionId, ghostId) => getGhostSessionActivityTracker().begin(key, sessionId, ghostId),
      now: () => Date.now(),
      ownerScope: {
        ...ghostOwnerScope,
        isStable: owner => {
          try { cardTarget.getStore()?.check?.(); } catch { return false; }
          return isCurrentPluginInteraction() && ghostOwnerScope.isStable(owner);
        },
        onInvalidated: id => { if (isCurrentPluginInteraction()) ghostOwnerScope.onInvalidated?.(id); },
      },
      log,
    });
  }
  return cardActionDispatcherSingleton;
}

export { GHOST_HOOK_FUSED_CHANNEL } from './runtimePluginHostCore.js';
export { setRuntimePluginDefaultsFrom } from './runtimePluginHostCore.js';
export const GHOST_MESSAGE_BLOCKED_CHANNEL = 'ghosts:user-message-blocked';
export const GHOST_MESSAGE_REWRITTEN_CHANNEL = 'ghosts:user-message-rewritten';
export const GHOST_ASSISTANT_REWRITTEN_CHANNEL = 'ghosts:assistant-message-rewritten';
export const GHOST_ASSISTANT_PENDING_CHANNEL = 'ghosts:assistant-message-pending';

const taskEventIndex = new GhostTaskEventIndex();
export const ghostComposerSnapshotDelivery: ComposerSnapshotDelivery = {
  interested: owner => !isAppSessionBoundaryPending() && isGhostOwnerStampCurrent(owner) && taskEventIndex.wantsComposerSnapshot(owner),
  publish: (snapshot, owner, stillCurrent) =>
    taskEventIndex.publishComposerSnapshot(snapshot, owner, stillCurrent, getGhostSubscriptionGateway),
};
let changeChecksSingleton: GhostChangeChecksSlot | null = null;
function getGhostChangeChecks(): GhostChangeChecksSlot {
  return changeChecksSingleton ??= new GhostChangeChecksSlot({
    owner: () => {
      if (isAppSessionBoundaryPending()) return null;
      const stamp = getGhostOwnerPushStamp();
      return stamp ? JSON.stringify([stamp.dataOwnerId, stamp.ownerGeneration]) : null;
    },
    list: availableGhosts,
    conversationChanges: hasConversationChanges,
    readTool: (providerId, tool, args, signal) => getGhostPipeDispatcher().callGhostTool({
      ghostId: providerId, tool, args, signal, timeoutMs: 4_000,
    }),
    wake: async ghost => {
      const result = await getGhostRuntime().spawn(ghost);
      if (!result.ok) throw new Error(result.reason);
    },
    send: sendToGhostLogic,
  });
}


const runtimePluginHost = createDesktopRuntimePluginHost({
  availableGhosts, listGhostNotificationCandidates, findGhostNotificationTarget, getGhostRuntime,
  isRunningInstall: (ghost) => runtimeSingleton?.isRunningInstall(ghost) === true
    && (getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(ghost.manifest)),
  sendToGhostLogic, broadcastGhostWindowPush, ghostOwnerScope, log, getGhostOwnerPushStamp,
  isGhostOwnerStampCurrent, findGhostForInstanceId,
  onRuntimeControlApplied: (id, sessionId) => recordAcceptedPluginUsage(id, 'control-point', 'automatic', sessionId),
  warmNodeWorker: (ghost) => getGhostNodeRuntimeBroker().warmOnDemand(ghost),
  remoteSources: () => ({
    locations: listGhostAgentLocations,
    remoteViews: readGhostAgentRemoteViews,
    remotePluginEngines: readGhostAgentRemotePluginEngines,
  }),
});
const { isGhostEligibleSession } = runtimePluginHost;
export const { getGhostSubscriptionGateway, hasEnabledUserMessageHookGhost, screenGhostUserMessage,
  getGhostRuntimePluginControl, ghostToolLifecycleControl, composeGhostRuntimeContext, ghostTaskSystemPrompt,
  searchGhostRuntimeMemories, screenGhostControlPoint, resolveGhostControlPointPlugin, isPluginModelRouteAvailableNow } = runtimePluginHost;

type PendingActivityRequest = {
  kind: GhostInteractionActivityKind;
  requestId: string;
};

export function createGhostSessionTap(sessionId: string, initialAgent = 'unknown'): {
  handleEvent(ev: MinimalAgentEvent & {
    turnOrigin?: { kind?: string };
    sessionInstanceId?: string;
    sessionTurnGeneration?: number;
  }): void;
  interactionObserver: {
    onStart(request: PendingActivityRequest, route?: { origin?: { kind?: string } }): void;
    onEnd(request: PendingActivityRequest, route?: { origin?: { kind?: string } }): void;
  };
  dispose(): void;
} {
  let prPublishTranslator: GhostTurnTranslator | null = null;
  let prPublishTracker: TurnPrPublishTracker | null = null;
  let disposed = false;
  let state: 'unknown' | 'resolving' | 'eligible' | 'pr-fallback-only' | 'ineligible' = 'unknown';
  const origin = new GhostTurnOriginTracker();
  let attempts = 0;
  const MAX_ATTEMPTS = 5;
  const MAX_PENDING = 32;
  type Publication = Parameters<GhostSubscriptionGateway['publish']>;
  const pending = new GhostTapPendingQueue<Publication>(MAX_PENDING, () => {
    log.warn('ghost session tap pending overflow while resolving eligibility', {
      sessionId,
      cap: MAX_PENDING,
    });
  });
  const prPending: MinimalAgentEvent[] = [];
  const pushPrPending = (ev: MinimalAgentEvent): void => {
    if (prPending.length >= MAX_PENDING) prPending.shift();
    prPending.push(ev);
  };
  const dispatchPrPublishEvent = (ev: MinimalAgentEvent): void => {
    if (!prPublishTranslator || !prPublishTracker) return;
    if (ev.type === 'done') {
      prPublishTracker.handleEvent(ev);
      prPublishTranslator.handleEvent(ev);
      return;
    }
    prPublishTranslator.handleEvent(ev);
    prPublishTracker.handleEvent(ev);
  };
  const initPrPublishFallback = (agentKind: string | undefined): void => {
    prPublishTracker = new TurnPrPublishTracker();
    prPublishTranslator = new GhostTurnTranslator({
      sessionId,
      agent: agentKind ?? 'unknown',
      trackModelRequests: false,
      now: () => Date.now(),
      sink: {
        turnStart: () => {
          prPublishTracker?.beginTurn();
        },
        turnEnd: (d) => {
          const unhandledPrs = prPublishTracker?.finishTurn(d.endReason === 'completed') ?? [];
          if (unhandledPrs.length > 0) {
            runGhostPrPublishFallback(sessionId, unhandledPrs);
          }
        },
      },
    });
  };

  let turnWasSharedGuest = false;
  let activeEventSharedGuest = false;
  const publish = (...event: Publication): void => {
    const sharedGuest = event[3] === true || activeEventSharedGuest || isSharedGuestTurnActive(sessionId) || turnWasSharedGuest;
    const stamped: Publication = [event[0], event[1], event[2], sharedGuest];
    if (state === 'eligible') getGhostSubscriptionGateway().publish(...stamped);
    else if (!disposed && (state === 'unknown' || state === 'resolving')) pending.push(stamped);
  };
  const activity = new GhostActivityTracker({
    sessionId,
    sink: { activity: (name, data) => publish('activity', name, data) },
  });
  let agent = initialAgent;
  const translator = new GhostTurnTranslator({
    sessionId,
    get agent() { return agent; },
    now: () => Date.now(),
    sink: {
      turnStart: d => {
        turnWasSharedGuest = isSharedGuestTurnActive(sessionId);
        publish('turn', 'did-turn-start', d);
        activity.beginTurn();
      },
      subagentUsage: d => publish('turn', 'did-subagent-usage', d),
      turnEnd: d => {
        activity.finishTurn();
        publish('turn', 'did-turn-end', d);
        turnWasSharedGuest = false;
      },
    },
  });
  const discardSubscription = (): void => {
    state = 'ineligible';
    pending.clear();
    translator.dispose();
    activity.reset();
  };

  const kickResolve = (): void => {
    if (state !== 'unknown') return;
    if (attempts >= MAX_ATTEMPTS) {
      discardSubscription();
      prPending.length = 0;
      return;
    }
    state = 'resolving';
    attempts += 1;
    void isGhostEligibleSession(sessionId).then((info) => {
      if (disposed) return;
      if (info.outcome === 'retry') {
        state = 'unknown';
        return;
      }
      if (info.outcome === 'ineligible') {
        discardSubscription();
        if (info.prPublishFallbackEligible) {
          initPrPublishFallback(info.agentKind);
          state = 'pr-fallback-only';
          const replayPr = prPending.splice(0);
          for (const ev of replayPr) dispatchPrPublishEvent(ev);
          return;
        }
        prPending.length = 0;
        return;
      }
      agent = info.agentKind ?? initialAgent;
      initPrPublishFallback(info.agentKind);
      state = 'eligible';
      const replay = pending.drain();
      const replayPr = prPending.splice(0);
      log.debug('ghost session tap eligible', {
        sessionId,
        replay: replay.length,
        ...(pending.dropped > 0 ? { droppedPending: pending.dropped } : {}),
      });
      for (const event of replay) publish(...event);
      for (const ev of replayPr) dispatchPrPublishEvent(ev);
    });
  };

  return {
    handleEvent(ev) {
      if (disposed) return;
      const eventIsSharedGuest = isSharedGuestTurnEvent(sessionId, ev);
      if (isSharedGuestTurnActive(sessionId)) turnWasSharedGuest = true;
      const prevEventSharedGuest = activeEventSharedGuest;
      activeEventSharedGuest = eventIsSharedGuest || turnWasSharedGuest;
      try {
        if (taskEventIndex.wantsToolEvent(ev.type)) {
          const owner = getGhostOwnerPushStamp();
          try {
            if (owner) {
              taskEventIndex.publishTool(
                sessionId,
                ev,
                owner,
                getGhostSubscriptionGateway,
                activeEventSharedGuest,
              );
            }
          } catch { log.warn('tool observation projection failed'); }
        }
        origin.noteEvent(ev);
        const isChildReceipt = ev.type === 'account_usage' && isIndependentChildUsageReceipt(ev.data);
        const isUserTurn = !ev.turnOrigin?.kind || ev.turnOrigin.kind === 'user' || isChildReceipt;
        const isPrTurn = isPrPublishFallbackTurnOrigin(ev.turnOrigin?.kind);
        if (!isUserTurn && !isPrTurn) return;
        if (state === 'ineligible') return;
        if (isUserTurn && state !== 'pr-fallback-only') {
          activity.handleEvent(ev);
          translator.handleEvent(ev);
        }
        if (state === 'eligible' || state === 'pr-fallback-only') {
          if (isPrTurn) dispatchPrPublishEvent(ev);
          return;
        }
        const snapshot: MinimalAgentEvent = {
          type: ev.type,
          data: ev.data,
          source: ev.source,
          ...(ev.turnContinuationId !== undefined
            ? { turnContinuationId: ev.turnContinuationId }
            : {}),
        };
        if (isPrTurn) {
          pushPrPending(snapshot);
        }
        kickResolve();
      } finally {
        activeEventSharedGuest = prevEventSharedGuest;
      }
    },
    interactionObserver: {
      onStart(request, route) {
        if (state === 'ineligible' || state === 'pr-fallback-only') return;
        if (!origin.acceptsInteraction(route)) return;
        activity.startInteraction(request.kind, request.requestId);
        if (state !== 'eligible') kickResolve();
      },
      onEnd(request, route) {
        if (state === 'ineligible' || state === 'pr-fallback-only') return;
        void route;
        activity.endInteraction(request.kind, request.requestId);
        if (state !== 'eligible') kickResolve();
      },
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      const guard = (stage: string, fn: () => void): void => {
        try {
          fn();
        } catch (err) {
          log.warn('ghost session tap dispose failed', {
            sessionId,
            stage,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };
      guard('activity', () => activity.finishAll());
      guard('turn', () => translator.dispose());
      guard('prPublish', () => prPublishTranslator?.dispose());
      activity.reset();
      prPublishTranslator = null;
      prPublishTracker = null;
      pending.clear();
      prPending.length = 0;
      state = 'ineligible';
    },
  };
}

export const ghostNativeRecoveryObserver: NonNullable<AgentDeps['nativeRecoveryObserver']> = sessionId => {
  if (!taskEventIndex.wantsNativeRecovery()) return undefined;
  const owner = getGhostOwnerPushStamp();
  if (!owner) return undefined;
  return {
    publish(engine, nativeEvent, metadata) {
      if (!taskEventIndex.wantsNativeRecovery() || !isGhostOwnerStampCurrent(owner) || isAppSessionBoundaryPending()) return;
      try { taskEventIndex.publishNativeRecovery({ sessionId, engine, nativeEvent, metadata }, owner, getGhostSubscriptionGateway); }
      catch { log.warn('native recovery event delivery failed'); }
    },
  };
};
const publishedModelsStore = () => createGhostKvStore({
  getRootDir: () => ownerScopedUserDataPath('ghost-published-models'),
  log,
});

const publishedHarnessesStore = () => createGhostKvStore({
  getRootDir: () => ownerScopedUserDataPath('ghost-published-harnesses'),
  log,
});

function publishedRouteModels(ghost: InstalledGhost) {
  return publishedRouteModelsForGhost(ghost, (instanceId) => publishedModelsStore().read(instanceId));
}

export function ghostPickerModels(): GhostPickerModel[] {
  const { uiLocale } = currentGhostAppContext().context;
  return listGhostPickerModels(availableGhosts(), (instanceId) => publishedModelsStore().read(instanceId), uiLocale);
}

export function ghostControlPointInfo(ghostId: string): GhostControlPointInfo[] {
  return getGhostControlPointInfo(availableGhosts(), ghostId);
}

export const routeGhostNewTask = createGhostNewTaskRouter({
  ownerScope: () => activeOwnerScopeKey(),
  findPlugin: id => findInstalledGhostByInstanceId(availableGhosts(), id) ?? null,
  readPublishedModels: publishedRouteModels,
  screen: (data, target) => screenGhostControlPoint('will-start-task', data, target),
  localViews: () => getDesktopProviderService({ allowSideEffects: false })
    .listProviders({ allowSideEffects: false, snapshotOnly: true }),
  localAgents: () => getPluginModelPickerAgents(),
  remoteViews: id => readGhostAgentRemoteViews?.(id) ?? Promise.resolve([]),
  harnessInstalled: (agent, device) => isPluginRouteHarnessInstalled(agent, device, readGhostAgentRemoteStatus),
  recordUsage(ghost) {
    if (ghost.approval.state !== 'approved') return;
    const id = installedGhostStoragePart(ghost);
    const approval = findGhostForUsageInstance(id)?.approval;
    if (approval?.state === 'approved' && approval.revision === ghost.approval.revision) {
      recordAcceptedPluginUsage(id, 'control-point', 'user');
    }
  },
  warn: (message, fields) => log.warn(message, fields),
});

export function ghostEventSourceCandidates(): GhostEventSourceCandidate[] {
  return listGhostEventSourceCandidates(availableGhosts(), (plugin) => pluginEventSourceStatus(plugin).state);
}

export function ghostControlPointCandidates(point: GhostControlPointId): GhostControlPointCandidate[] {
  return listGhostControlPointCandidates(availableGhosts(), point);
}

export function broadcastGhostMessageBlocked(payload: {
  sessionId: string;
  clientId: string;
  ghostId: string;
  ghostName: string;
  reason: string;
  text: string;
}): void {
  broadcastGhostWindowPush(GHOST_MESSAGE_BLOCKED_CHANNEL, payload);
}

export function broadcastGhostMessageRewritten(payload: {
  sessionId: string;
  clientId: string;
  ghostId: string;
  ghostName: string;
  text: string;
  originalText: string;
}): void {
  broadcastGhostWindowPush(GHOST_MESSAGE_REWRITTEN_CHANNEL, payload);
}

export function hasEnabledGhostAssistantHook(): boolean {
  return availableGhosts().some(
    (g) => g.enabled && g.manifest.subscribe?.hooks?.includes('will-assistant-message'),
  );
}

function broadcastGhostAssistantRewritten(
  payload: {
    sessionId: string;
    clientId: string;
    ghostId: string;
    ghostName: string;
    text: string;
  },
  ownerStamp?: DataOwnerPushStamp,
): void {
  broadcastGhostWindowPush(GHOST_ASSISTANT_REWRITTEN_CHANNEL, payload, ownerStamp);
}

function broadcastGhostAssistantPending(
  sessionId: string,
  clientId: string,
  pending: boolean,
  ownerStamp?: DataOwnerPushStamp,
): void {
  broadcastGhostWindowPush(
    GHOST_ASSISTANT_PENDING_CHANNEL,
    { sessionId, clientId, pending },
    ownerStamp,
  );
}

async function applyGhostAssistantRenderCard(
  sessionId: string,
  clientId: string,
  card: { ghostId: string; ghostName: string; html: string; height?: number },
  ownerStamp?: DataOwnerPushStamp,
): Promise<void> {
  if (ownerStamp !== undefined && !isGhostOwnerStampCurrent(ownerStamp)) return;
  const sanitized = sanitizeGhostCardHtml(card.html);
  if (!sanitized.ok) {
    log.warn('ghost assistant render card rejected by sanitizer', {
      sessionId,
      reason: sanitized.reason,
    });
    return;
  }
  const heightRaw =
    typeof card.height === 'number' && Number.isFinite(card.height)
      ? Math.round(card.height)
      : GHOST_CARD_HEIGHT_DEFAULT;
  const height = Math.min(GHOST_CARD_HEIGHT_MAX, Math.max(GHOST_CARD_HEIGHT_MIN, heightRaw));
  const now = Date.now();
  await upsertGhostCard({
    callId: clientId,
    ghostId: card.ghostId,
    sessionId,
    html: sanitized.html,
    height,
    v: 1,
    updatedAt: now,
  }).catch((err) => {
    log.warn('ghost assistant render card persist failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  if (ownerStamp !== undefined && !isGhostOwnerStampCurrent(ownerStamp)) return;
  trackCardPrRefs({ sessionId, html: sanitized.html });
  broadcastGhostWindowPush(
    GHOST_CARD_UPDATED_CHANNEL,
    {
      callId: clientId,
      sessionId,
      ghostId: card.ghostId,
      toolUseId: null,
      html: sanitized.html,
      animatedHtml: null,
      height,
      turnCard: true,
    },
    ownerStamp,
  );
}

export function runGhostAssistantReplyHook(
  sessionId: string,
  clientId: string,
  text: string,
): void {
  const ownerStamp = getGhostOwnerPushStamp();
  const sharedGuest = isSharedGuestTurnActive(sessionId);
  const isCurrent = () => isGhostOwnerStampCurrent(ownerStamp);
  void runAssistantReplyHook(
    {
      isCurrent,
      ownerScope: activeOwnerScopeKey,
      hasHook: hasEnabledGhostAssistantHook,
      isEligible: async (sid) =>
        isCurrent() && (await isGhostEligibleSession(sid)).outcome === 'eligible',
      screen: async (sid, t) => {
        if (!isCurrent()) return { action: 'allow' as const };
        const result = await withSharedGuestInput(sid, sharedGuest, () =>
          getGhostSubscriptionGateway().screenAssistantMessage(
            { sessionId: sid, text: t },
            ownerStamp,
          ),
        );
        return isCurrent() ? result : { action: 'allow' as const };
      },
      persistRewrite: async (sid, cid, t) => {
        if (!isCurrent()) return;
        await updateMessageContent(sid, cid, t);
      },
      applyRenderCard: (sid, cid, cardArg) =>
        applyGhostAssistantRenderCard(sid, cid, cardArg, ownerStamp),
      broadcastRewritten: (payload) => broadcastGhostAssistantRewritten(payload, ownerStamp),
      setPending: (sid, cid, pending) =>
        broadcastGhostAssistantPending(sid, cid, pending, ownerStamp),
      log,
    },
    sessionId,
    clientId,
    text,
  );
}

let prPublishFallbackGoalActiveProvider: ((sessionId: string) => Promise<boolean> | boolean) | null = null;

export function setPrPublishFallbackGoalActiveProvider(
  provider: ((sessionId: string) => Promise<boolean> | boolean) | null,
): void {
  prPublishFallbackGoalActiveProvider = provider;
}

function runGhostPrPublishFallback(sessionId: string, prs: readonly PrRef[]): void {
  const ownerStamp = getGhostOwnerPushStamp();
  const ownerScope = captureDataOwnerBroadcastScope();
  const isCurrent = () =>
    isGhostOwnerStampCurrent(ownerStamp) && !isAppSessionBoundaryPending();
  void runPublishedPrCardFallback(
    {
      isCurrent,
      getSessionSnapshot: async (sid) => {
        const [snapshot, goalActive] = await Promise.all([
          getSessionFsSnapshot(sid),
          prPublishFallbackGoalActiveProvider
            ? Promise.resolve(prPublishFallbackGoalActiveProvider(sid)).catch(() => false)
            : Promise.resolve(false),
        ]);
        if (!snapshot) return null;
        return toGhostSessionContextSnapshot(snapshot, {
          workdirIsReadOnly:
            workdirWriteVerdict(snapshot.permissionMode, snapshot.planModeEnabled) === 'deny',
          goalActive,
        });
      },
      resolveGithubTarget: async (workingDir) => {
        const installed = await listInstalledGhostsAsync();
        if (!isCurrent()) return null;
        const visibility = classifyGhostVisibility(CINDY_GITHUB_GHOST_ID, workingDir, {
          listGhosts: () => installed,
          isAvailableForActiveSession: isGhostAvailableForActiveSession,
          isDisabledForWorkdir: isGhostDisabledForWorkdir,
        });
        if (!visibility.ok) return null;
        const ghost = visibility.ghost;
        if (!(ghost.manifest.tools ?? []).some((tool) => tool.name === CINDY_GITHUB_PR_CARD_TOOL)) {
          return null;
        }
        const instanceId = installedGhostStoragePart(ghost);
        if (getGhostSetupAssessment(instanceId).state !== 'ready') return null;
        return {
          instanceId,
          logicalGhostId: pluginStoragePart(installedGhostLogicalIdentity(ghost)),
          wantsSessionContext: ghost.manifest.sessionContext === true,
        };
      },
      buildSessionContext: (sid, snapshot) =>
        deriveGhostSessionContext(sid, snapshot.workingDir, snapshot) as unknown as Record<string, unknown>,
      registerCardCall: (callId, target, sid) => {
        getGhostCardService().registerCall(callId, {
          ghostId: target.instanceId,
          logicalGhostId: target.logicalGhostId,
          tool: CINDY_GITHUB_PR_CARD_TOOL,
          toolUseId: null,
          sessionId: sid,
          remoteHostId: null,
        });
      },
      finalizeCardCall: (callId) => getGhostCardService().finalizeCall(callId),
      anchorFallbackCard: async ({ sessionId: sid, callId, repo, prNumber, result }) => {
        if (!isCurrent()) return;
        await getGhostCardService().flushWrites();
        if (!isCurrent()) return;
        const row = await getSessionRowSnapshot(sid);
        if (!row || !isCurrent()) return;
        const toolUseId = `pr-fallback-${callId}`;
        const now = Date.now();
        await createMessage(
          sid,
          {
            clientId: `pr-fallback-use-${callId}`,
            role: 'tool_use',
            toolUseId,
            content: {
              toolUseId,
              toolName: 'mcp:cindy:ghost_call',
              input: {
                ghost_id: CINDY_GITHUB_GHOST_ID,
                namespace: null,
                tool: CINDY_GITHUB_PR_CARD_TOOL,
                args: { repo, pr: String(prNumber), published: true },
              },
            },
            createdAt: now,
          },
          { shouldBroadcast: isCurrent, broadcastOwnerScope: ownerScope },
        );
        if (!isCurrent()) return;
        await createMessage(
          sid,
          {
            clientId: `pr-fallback-result-${callId}`,
            role: 'tool_result',
            toolUseId,
            content: JSON.stringify({ ok: true, result, xdt_card_id: callId }),
            createdAt: now + 1,
          },
          { shouldBroadcast: isCurrent, broadcastOwnerScope: ownerScope },
        );
      },
      callPrCard: ({ instanceId, callId, sessionId: sid, args }) =>
        getGhostPipeDispatcher().callGhostTool({
          ghostId: instanceId,
          tool: CINDY_GITHUB_PR_CARD_TOOL,
          args,
          callId,
          sessionId: sid,
          recordUsage: false,
        }),
      log,
    },
    sessionId,
    prs,
  );
}

export function notifyGhostSessionEvent(
  kind: 'created' | 'archived' | 'switched',
  data: { sessionId: string; workdir?: string },
  shouldPublish: () => boolean | Promise<boolean> = () => true,
  onRetry: (resetPrimary?: boolean) => void = () => {},
): void {
  void (async () => {
    try {
      const owner = ghostOwnerScope.capture();
      let publishSessionEvent: Awaited<ReturnType<GhostSubscriptionGateway['preparePublish']>>;
      try {
        publishSessionEvent = await getGhostSubscriptionGateway().preparePublish('session');
      } catch {
        onRetry(true);
        return;
      }
      if (!publishSessionEvent) {
        if (ghostOwnerScope.isCurrent(owner) && ghostOwnerScope.isStable(owner)) {
          await shouldPublish();
        }
        return;
      }
      const info = await isGhostEligibleSession(
        data.sessionId,
        kind === 'switched' ? 'session-switch' : 'default',
      );
      if (info.outcome !== 'eligible') {
        if (info.outcome === 'retry') onRetry();
        return;
      }
      const payload =
        data.workdir === undefined && info.workdir !== undefined
          ? { ...data, workdir: info.workdir }
          : data;
      if (!(await shouldPublish())) return;
      if (!ghostOwnerScope.isCurrent(owner) || !ghostOwnerScope.isStable(owner)) return;
      publishSessionEvent(
        kind === 'created'
          ? 'did-session-created'
          : kind === 'archived'
            ? 'did-session-archived'
            : 'did-session-switched',
        payload,
      );
    } catch {
    }
  })();
}

const ghostPrimarySessionFocusTracker = createGhostPrimarySessionFocusTracker(
  (sessionId) =>
    resolveGhostPrimarySessionId(
      sessionId,
      getSessionRowSnapshot,
      async (workerSessionId) =>
        (await getTeamByWorkerSession(workerSessionId))?.leadSessionId ?? null,
    ),
  (sessionId, claim, releaseRaw) =>
    notifyGhostSessionEvent('switched', { sessionId }, claim, releaseRaw),
);
const ghostSessionFocusTracker = createGhostSessionFocusTracker(() => {});
export function noteGhostSessionFocused(sessionId: string | null): void {
  void ghostPrimarySessionFocusTracker.note(sessionId);
  noteGhostWindowFocus(sessionId);
}

function noteGhostWindowFocus(sessionId: string | null): void {
  ghostSessionFocusTracker.note(sessionId);
  void refreshMivoLibraryExtraDirGrant().catch((error) => {
    log.warn('library extraDirs focus sync failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

const ghostSessionFocusByWebContents = new Map<number, string | null>();
const ghostSessionFocusTrackedWebContents = new Set<number>();

export function noteHostDelegatedGhostWindowFocus(sender: WebContents, input: unknown): void {
  noteGhostWindowFocus(recordGhostWindowSessionFocus(sender, input));
}

function recordGhostWindowSessionFocus(sender: WebContents, input: unknown): string | null {
  const sessionId = typeof input === 'string' && input.trim().length > 0 && input.trim().length <= 128
    ? input.trim()
    : null;
  const previous = ghostSessionFocusByWebContents.get(sender.id);
  if (previous !== sessionId) {
    ghostSessionFocusByWebContents.set(sender.id, sessionId);
    if (!ghostSessionFocusTrackedWebContents.has(sender.id)) {
      ghostSessionFocusTrackedWebContents.add(sender.id);
      onceWebContentsEvent(sender, 'destroyed', () => {
        ghostSessionFocusByWebContents.delete(sender.id);
        ghostSessionFocusTrackedWebContents.delete(sender.id);
      });
    }
  }
  return sessionId;
}

function mainShellWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter(
    (window) => !window.isDestroyed() && isMainShellWindowUrl(window.webContents.getURL()),
  );
}

let cindySlotSingleton: GhostCindySlot | null = null;
const anonymousDownloadRoots = new Map<string, { root: string; scope: string }>();
const pluginDownloads = new PluginDownloadSlot({
  guardedFetch: (...args) => guardedOutboundFetch(...args),
  getGhost: findGhostForInstanceId,
  isSharedGuestCall: (ghostId, callId) =>
    isPluginHostToolSharedGuestCaller(ghostId, callId, getPendingGhostCallLookup(), isSharedGuestTurnActive),
  root: id => {
    const root = ownerScopedUserDataPath('plugin-downloads', id);
    if (!getActiveAppSession().dataOwnerId) anonymousDownloadRoots.set(id, { root, scope: activeOwnerScopeKey() });
    return root;
  },
  scope: activeOwnerScopeKey, send: sendToGhostLogic, download: createDownloader(),
  confirmationUnavailableMessage: () => t('settings.ghosts.downloadConsent.unavailable'),
  confirm: ({ ghost, hostname, filename, bytes, text }, signal) => {
    return ensureGhostConfirmDialogBridge().requestOutcome({
      ghostId: installedGhostStoragePart(ghost), ghostName: ghost.manifest.name, iconDataUrl: ghost.iconDataUrl,
      title: t('settings.ghosts.downloadConsent.title'), body: '',
      download: { hostname, filename, bytes: bytes ?? null, note: text?.body },
      confirmText: text?.confirmText ?? t('settings.ghosts.downloadConsent.download'), cancelText: null, danger: false,
    }, undefined, signal);
  },
});
let networkSlotSingleton: GhostNetworkSlot | null = null;
let notifySlotSingleton: GhostNotifySlot | null = null;
let connectionAudienceResolverSingleton: ConnectionAudienceResolver | null = null;
let connectionTokenProviderSingleton: ConnectionTokenProvider | null = null;
let pluginMarketLedgerSingleton: PluginMarketLedger | null = null;
let ghostFirstPartyFactsLoaderSingleton: GhostFirstPartyFactsLoader | null = null;

function getPluginMarketLedger(): PluginMarketLedger {
  if (!pluginMarketLedgerSingleton) {
    pluginMarketLedgerSingleton = new PluginMarketLedger(() =>
      ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
    );
  }
  return pluginMarketLedgerSingleton;
}

export function getPluginSessionInstallationKey(ghost: InstalledGhost): string | undefined {
  return resolvePluginSessionInstallationKey(
    ghost,
    (target) => getPluginMarketLedger().lookupInstallationForAuthorization(target),
    (dir) => {
      const snapshot = readInstalledGhostManifestSnapshot(dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      return snapshot.ok ? snapshot.snapshot.rawManifestSha256 : null;
    },
  );
}

export function getPluginSessionCleanupKey(ghost: InstalledGhost): string | undefined {
  return resolvePluginSessionCleanupKey(
    ghost,
    (target) => getPluginMarketLedger().lookupInstallationForAuthorization(target),
    (dir) => {
      const snapshot = readInstalledGhostManifestSnapshot(dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      return snapshot.ok ? snapshot.snapshot.rawManifestSha256 : null;
    },
  );
}

function pluginMarketAuthorizationTargetFor(ghostId: string): { ghostId: string; namespace?: string | null } {
  const ghost = findGhostForInstanceId(ghostId);
  if (ghost) return { ghostId: ghost.manifest.id, ...deliveryNamespaceFields(ghost) };
  const identity = parsePluginInstanceId(ghostId);
  return identity ?? { ghostId };
}

const SCHEDULE_HOOK_MARKET_NAME_TIMEOUT_MS = 5_000;

function nameWithin(lookup: Promise<string | undefined>, ms: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    void lookup.catch(() => undefined).then((name) => {
      clearTimeout(timer);
      resolve(name);
    });
  });
}

export function getActiveOwnerPluginSkillProjection(): PluginSkillProjectionRemapTarget | undefined {
  if (isAppSessionBoundaryPending()) return undefined;
  try {
    const ownerScope = activeOwnerScopeKey();
    const manager = getGhostManager();
    return {
      skillsRoot: path.join(ghostSkillPluginRoot(manager.approvalStateRoot()), 'skills'),
      resolveStoragePart: (identity) => {
        if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) return null;
        try {
          return manager.resolveConfirmedSkillProjectionStoragePart(identity);
        } catch {
          return null;
        }
      },
    };
  } catch {
    return undefined;
  }
}

export async function diagnoseScheduleHookPluginForActiveOwner(
  command: string,
  marketName?: (pluginId: string) => Promise<string | undefined>,
): Promise<PreRunHookMissingPlugin | undefined> {
  if (isAppSessionBoundaryPending()) return undefined;
  const manager = getGhostManager();
  return diagnoseScheduleHookPlugin(command, {
    skillsRoot: path.join(ghostSkillPluginRoot(manager.approvalStateRoot()), 'skills'),
    findInstalled: (ghostId, namespace) => {
      const resolved = resolveInstalledGhost(manager.list(), ghostId, namespace);
      return resolved.status === 'unique'
        ? { name: resolved.ghost.manifest.name, enabled: resolved.ghost.enabled }
        : null;
    },
    lookupMarket: async (ghostId, namespace) => {
      const pluginId = getPluginMarketLedger().installationForPlugin({ ghostId, namespace })?.pluginId;
      if (!pluginId) return null;
      const name = marketName ? await nameWithin(marketName(pluginId), SCHEDULE_HOOK_MARKET_NAME_TIMEOUT_MS) : undefined;
      return { pluginId, ...(name ? { name } : {}) };
    },
  });
}

function readPluginUsageIdentity(ghost: InstalledGhost) {
  try {
    const result = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    return pluginUsageIdentity(ghost, getPluginMarketLedger().installationForPlugin({ ghostId: ghost.manifest.id, ...deliveryNamespaceFields(ghost) }),
      result.ok ? installedMarketManifestIdentity(result.snapshot) : null,
      pluginUsageServerRoot());
  } catch { return null; }
}

function captureManagedPluginOperation(ghost: InstalledGhost) {
  const report = capturePluginUsageOperationReporter();
  const identity = report && readPluginUsageIdentity(ghost);
  if (!report || !identity) return undefined;
  return (fact: PluginUsageOperationFact) => report(identity, fact);
}

export function bindPluginUsageForegroundInput(win: BrowserWindow): void {
  initializePluginUsageForegroundAdmission();
  installPluginUsageForegroundInput(win, observePluginUsageForegroundInput, shouldSamplePluginUsageForegroundInput);
}

function observePluginUsageForegroundInput(): void {
  sampleEnabledPluginsOnForegroundInput(async current => {
    const ghosts = await listAvailableGhostsAsync();
    if (!current()) return { identities: [], complete: false };
    const ledger = getPluginMarketLedger().createListingLookup({ trackCurrent: false });
    return collectEnabledPluginUsageSample(ghosts, ledger.lookup, pluginUsageServerRoot());
  });
}

function pluginUsageServerRoot(): string {
  try { return getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, ''); }
  catch { return ''; }
}

async function bindPluginUsage(ghost: InstalledGhost, previousRevision?: string, force = false): Promise<void> {
  const scope = activeOwnerScopeKey();
  const service = currentPluginUsageService();
  if (!service) return;
  const instanceKey = installedGhostStoragePart(ghost);
  const existing = ghost.approval.state === 'approved' && typeof service.captureBound === 'function'
    ? service.captureBound(instanceKey, ghost.approval.revision)
    : null;
  if (!force && previousRevision === undefined && existing) return;
  try {
    await withGhostInstallLock(ghost.manifest.id, async () => {
      if (activeOwnerScopeKey() !== scope || isAppSessionBoundaryPending()) return;
      const manager = getGhostManager();
      const installed = manager.findInstalledInstance(instanceKey)
        ?? findInstalledGhostByInstanceId(manager.list(), instanceKey);
      const identity = installed && readPluginUsageIdentity(installed);
      if (identity) await service.bind(identity, previousRevision);
    });
  }
  catch { log.warn('plugin usage binding unavailable'); }
}

export async function refreshPluginUsageBindings(force = false): Promise<void> {
  const scope = activeOwnerScopeKey();
  for (const ghost of getGhostManager().list()) {
    if (activeOwnerScopeKey() !== scope || isAppSessionBoundaryPending()) return;
    await bindPluginUsage(ghost, undefined, force);
  }
}

function readInstalledGhostManifestIdentity(
  ghostId: string,
): InstalledMarketManifestIdentity | null {
  const ghost = findGhostForInstanceId(ghostId);
  if (!ghost) return null;
  const result = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
  return result.ok ? installedMarketManifestIdentity(result.snapshot) : null;
}

function getDebugIdentityConfirmationStore() {
  return createDebugIdentityConfirmationStore(
    () => ownerScopedUserDataPath('plugin-identity', DEBUG_IDENTITY_CONFIRMATIONS_FILE),
  );
}

function getConnectionAudienceResolver(): ConnectionAudienceResolver {
  if (!connectionAudienceResolverSingleton) {
    connectionAudienceResolverSingleton = loadConnectionAudienceResolver({
      readInstalledManifestIdentity: readInstalledGhostManifestIdentity,
      readMarketInstallation: (ghostId) =>
        getPluginMarketLedger().lookupInstallationForOidc(pluginMarketAuthorizationTargetFor(ghostId)),
      readApprovedPackageSha256: (ghostId) =>
        getGhostManager().approvedInstallEvidence(ghostId)?.packageSha256 ?? null,
      readInstallApproval: (ghostId) => findGhostForInstanceId(ghostId)?.approval,
      readDebugIdentityConfirmation: (ghostId) => {
        const ghost = findGhostForInstanceId(ghostId);
        return ghost ? getDebugIdentityConfirmationStore().read(installedGhostStoragePart(ghost)) : null;
      },
      readInstallOrigin: (ghostId) => getGhostManager().readEffectiveInstallOrigin(ghostId),
      readInstallNamespace: (ghostId) => getGhostManager().readDeliveryNamespace(ghostId),
      readNamespaceState: (ghostId) => getGhostManager().readNamespaceState(ghostId),
      isPendingLegacyNamespace: (ghostId) => getGhostManager().isPendingLegacyNamespace(ghostId),
      isPendingLegacyForge: (ghostId) => getGhostManager().isPendingLegacyForge(ghostId),
      lookupOrganizationPrefix: (orgId) =>
        createOrganizationPrefixStore(
          ownerScopedUserDataPath('plugin-market', 'organization.v1.json'),
        ).lookup(orgId),
      log,
    });
  }
  return connectionAudienceResolverSingleton;
}

function resolveConnectionAudienceForGhost(ghostId: string): ConnectionAudienceResolution | null {
  const state = getAuthState();
  const user = state.isAuthenticated ? state.user : null;
  if (!user) return null;
  return getConnectionAudienceResolver().resolve(ghostId, {
    membershipId: user.id,
    membershipKind: user.membershipKind,
    orgId: user.orgId,
    orgSlug: user.orgSlug,
  });
}

function explainConnectionAudienceForGhost(ghostId: string): ConnectionAudienceRejection | null {
  const state = getAuthState();
  const user = state.isAuthenticated ? state.user : null;
  if (!user) return getConnectionAudienceResolver().explain(ghostId, null);
  return getConnectionAudienceResolver().explain(ghostId, {
    membershipId: user.id,
    membershipKind: user.membershipKind,
    orgId: user.orgId,
    orgSlug: user.orgSlug,
  });
}

function getGhostFirstPartyFactsLoader(): GhostFirstPartyFactsLoader {
  if (!ghostFirstPartyFactsLoaderSingleton) {
    ghostFirstPartyFactsLoaderSingleton = loadGhostFirstPartyFactsLoader({
      readInstalledBuiltin: (ghostId) => findGhostForInstanceId(ghostId)?.builtin === true,
      readMarketInstallation: (ghostId) =>
        getPluginMarketLedger().installationForAuthorization(pluginMarketAuthorizationTargetFor(ghostId)),
      readApprovedPackageSha256: (ghostId) =>
        getGhostManager().approvedInstallEvidence(ghostId)?.packageSha256 ?? null,
      lookupOrganizationPrefix: (orgId) =>
        createOrganizationPrefixStore(
          ownerScopedUserDataPath('plugin-market', 'organization.v1.json'),
        ).lookup(orgId),
      readInstallOrigin: (ghostId) => getGhostManager().readEffectiveInstallOrigin(ghostId),
      readInstallNamespace: (ghostId) => getGhostManager().readDeliveryNamespace(ghostId),
      readNamespaceState: (ghostId) => getGhostManager().readNamespaceState(ghostId),
      isPendingLegacyForge: (ghostId) => getGhostManager().isPendingLegacyForge(ghostId),
      isPendingLegacyNamespace: (ghostId) => getGhostManager().isPendingLegacyNamespace(ghostId),
      readLegacyFirstPartyEligible: (ghostId) => getGhostManager().readLegacyFirstPartyEligible(ghostId),
      readTrustedSource: (ghostId) => {
        const lookupId = isValidPluginInstallRelId(ghostId)
          ? pluginInstallStoragePart(ghostId)
          : ghostId;
        const exact = lookupId !== ghostId ? getGhostManager().findInstalledInstance(lookupId) : undefined;
        const ghost = exact && installedGhostPhysicalRelId(exact) === ghostId
          ? (isGhostAvailableForActiveSession(installedGhostStoragePart(exact)) ? exact : null)
          : findGhostForInstanceId(ghostId);
        if (!ghost?.builtin || ghost.trust?.level !== 'cindy-official') return null;
        const evidence = getGhostManager().approvedInstallEvidence(ghostId);
        if (!evidence?.packageSha256) return null;
        return {
          kind: 'builtin-official',
          ghostId: ghost.manifest.id,
          namespace: ghost.namespace ?? null,
          packageSha256: evidence.packageSha256,
        };
      },
    });
  }
  return ghostFirstPartyFactsLoaderSingleton;
}

export function loadGhostFirstPartyFactsForGhost(
  ghostId: string,
  purpose: GhostFirstPartyFactsPurpose,
  overrides?: GhostFirstPartyFactsOverrides,
): GhostFirstPartyFactsLoad {
  const state = getAuthState();
  const user = state.isAuthenticated ? state.user : null;
  return getGhostFirstPartyFactsLoader().load(
    ghostId,
    purpose,
    {
      membershipKind: user?.membershipKind ?? 'personal',
      orgId: user?.orgId ?? null,
      orgSlug: user?.orgSlug ?? null,
    },
    overrides,
  );
}


export function readByokModelRelayOrganization(ghostId: string): string | null {
  const loaded = loadGhostFirstPartyFactsForGhost(ghostId, 'runtime');
  return loaded.kind === 'ready' ? byokModelRelayOrganization(loaded.facts) : null;
}

export function readBoundByokModels(ghostId: string): Record<string, string[]> | undefined {
  const directory = readByokPluginDirectory();
  const result = loadGhostFirstPartyFactsForGhost(ghostId, 'runtime');
  if (result.kind !== 'ready' || result.facts.marketRecord?.source !== 'market') return undefined;
  const record = getPluginMarketLedger().installationForAuthorization(pluginMarketAuthorizationTargetFor(ghostId));
  if (!record || !record.installed || record.scope !== 'organization'
    || record.source !== 'market' || record.ghostId !== result.facts.ghostId || record.namespace !== result.facts.namespace
    || record.sha256 !== result.facts.marketRecord.approvedPackageSha256) return undefined;
  if (!directory.organizationId || record.organizationId !== directory.organizationId
    || byokModelRelayOrganization(result.facts) !== directory.organizationId) return record.byokManaged || record.byokBindingProviderIds?.length ? {} : undefined;
  return boundByokModelsForRecord(record, directory);
}

function isGhostTokenBrokerAuthorized(
  ghostId: string,
  purpose: GhostFirstPartyFactsPurpose,
  overrides?: GhostFirstPartyFactsOverrides,
  brokerSlug?: string,
): boolean {
  return authorizeGhostTokenBroker(
    ghostId,
    loadGhostFirstPartyFactsForGhost(ghostId, purpose, overrides),
    brokerSlug,
  );
}

export function getConnectionTokenProvider(): ConnectionTokenProvider {
  if (!connectionTokenProviderSingleton) {
    connectionTokenProviderSingleton = new ConnectionTokenProvider({
      issue: (audience, context) => {
        const request = connectionTokenRequestFor(audience, context);
        return serverApiFetch<IssuedConnectionToken>(request.path, {
          method: 'POST',
          body: request.body,
          baseUrl: () => getClientEndpoint('authApiBaseUrl'),
          timeoutMs: 15_000,
          redactErrorDetails: true,
          allowedRedactedErrorCodes: request.allowedErrorCodes,
        });
      },
    });
  }
  return connectionTokenProviderSingleton;
}

export const GHOST_NOTIFY_CHANNEL = 'ghosts:notify';

const hostNoticeLastAt = new Map<string, number>();

export function broadcastGhostHostNotice(
  ghostId: string,
  notice: {
    textKey: GhostHostNoticeKey;
    textArgs?: Record<string, string>;
    tone?: 'info' | 'success' | 'warning' | 'error';
  },
): void {
  const ghost = findGhostForInstanceId(ghostId);
  if (!ghost) return;
  const now = Date.now();
  const last = hostNoticeLastAt.get(ghostId);
  if (last !== undefined && now - last < GHOST_NOTIFY_MIN_INTERVAL_MS) return;
  hostNoticeLastAt.set(ghostId, now);
  const textArgs = notice.textArgs
    ? Object.fromEntries(
        Object.entries(notice.textArgs).map(([k, v]) => [
          k,
          sanitizeGhostNoticeText(v).replace(/\n+/g, ' ').slice(0, 200),
        ]),
      )
    : undefined;
  const payload = {
    ghostId,
    name: ghost.manifest.name,
    ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
    tone: notice.tone ?? 'success',
    textKey: notice.textKey,
    ...(textArgs ? { textArgs } : {}),
  };
  broadcastGhostWindowPush(GHOST_NOTIFY_CHANNEL, payload);
  log.info('ghost host notice shown', { ghostId, textKey: notice.textKey });
}

export function getGhostNotifySlot(): GhostNotifySlot {
  if (!notifySlotSingleton) {
    notifySlotSingleton = new GhostNotifySlot({
      getGhost: findGhostForInstanceId,
      broadcast: (payload) => {
        broadcastGhostWindowPush(GHOST_NOTIFY_CHANNEL, payload);
      },
      deliverMobile: (pageId, payload) => mobilePluginPages?.notify(pageId, payload.ghostId, payload.text) ?? false,
      log,
    });
  }
  return notifySlotSingleton;
}

let badgeSlotSingleton: GhostBadgeSlot | null = null;

export const GHOST_BADGE_CHANNEL = 'ghosts:badge';

export const GHOST_UNREAD_SNAPSHOT_CHANNEL = 'ghosts:unread-snapshot';

export function sendToTrustedAppWindows(channel: string, payload: unknown): number {
  return sendGhostTrustedWindowPush(channel, payload);
}

function broadcastGhostBadge(payload: {
  ghostId: string;
  unread: boolean;
  summary?: string;
  at?: number;
}): void {
  sendToTrustedAppWindows(GHOST_BADGE_CHANNEL, payload);
  notifyMobilePluginsChanged();
}

function broadcastGhostUnreadSnapshot(): void {
  const entries = visibleGhostUnread();
  sendToTrustedAppWindows(GHOST_UNREAD_SNAPSHOT_CHANNEL, { entries });
}

function visibleGhostUnread(): GhostUnreadEntry[] {
  try {
    const entries = loadGhostUnread();
    if (entries.length === 0) return [];
    return projectVisibleGhostUnread(entries, availableGhosts());
  } catch (error) {
    log.warn('ghost unread 读取失败', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

export function getGhostBadgeSlot(): GhostBadgeSlot {
  if (!badgeSlotSingleton) {
    badgeSlotSingleton = new GhostBadgeSlot({
      getGhost: findGhostForInstanceId,
      mark: (ghostId, summary, at) => {
        try {
          for (const evictedId of markGhostUnread(ghostId, summary, at).evicted) {
            broadcastGhostBadge({ ghostId: evictedId, unread: false });
          }
          return true;
        } catch (error) {
          log.warn('ghost unread 落盘失败', {
            ghostId,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        }
      },
      clear: (ghostId) => {
        try {
          return clearGhostUnread(ghostId) !== null;
        } catch (error) {
          log.warn('ghost unread 清除失败', {
            ghostId,
            error: error instanceof Error ? error.message : String(error),
          });
          return true;
        }
      },
      broadcast: broadcastGhostBadge,
      log,
    });
  }
  return badgeSlotSingleton;
}

function extinguishGhostUnread(ghostId: string, seenAt?: number): void {
  try {
    if (clearGhostUnread(ghostId, seenAt) === null) return;
  } catch (error) {
    log.warn('ghost unread 清除失败', {
      ghostId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  broadcastGhostBadge({ ghostId, unread: false });
}

function suspendGhostUnreadProjection(ghostId: string): void {
  badgeSlotSingleton?.forget(ghostId);
  broadcastGhostBadge({ ghostId, unread: false });
}

function sweepRevokedGhostUnread(ghosts: InstalledGhost[], rosterAuthoritative: boolean): void {
  let entries: GhostUnreadEntry[];
  try {
    entries = loadGhostUnread();
  } catch {
    return;
  }
  for (const id of selectRevokedGhostUnreadIds(entries, ghosts, rosterAuthoritative)) {
    extinguishGhostUnread(id);
  }
}

function resumeGhostUnreadProjection(ghostId: string): void {
  let entry: GhostUnreadEntry | null = null;
  try {
    entry = readGhostUnread(ghostId);
  } catch (error) {
    log.warn('ghost unread 读取失败', {
      ghostId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (!entry) return;
  broadcastGhostBadge({
    ghostId,
    unread: true,
    ...(entry.summary ? { summary: entry.summary } : {}),
    at: entry.at,
  });
}

let confirmSlotSingleton: GhostConfirmSlot | null = null;

export const GHOST_CONFIRM_CHANNEL = 'ghosts:confirm-request';
export const GHOST_CONFIRM_DISMISSED_CHANNEL = 'ghosts:confirm-dismissed';
export const FORGE_OIDC_INSTALL_CONFIRM_CHANNEL = 'forge-oidc-install:confirm-request';
export const GHOST_INSTALL_CONSENT_REQUEST_CHANNEL = 'ghosts:install-consent:request';
export const GHOST_INSTALL_CONSENT_DISMISSED_CHANNEL = 'ghosts:install-consent:dismissed';

const installConsentWindowBridge = new GhostInstallConsentWindowBridge();
const trackedInstallConsentRequesters = new WeakSet<WebContents>();

export function resolveWindowGhostInstallConsent(senderId: number, raw: unknown): boolean {
  const p = raw as { requestId?: unknown; confirmed?: unknown; deferAfterEngineTurns?: unknown } | null;
  if (
    !p ||
    typeof p.requestId !== 'string' ||
    p.requestId.length === 0 ||
    p.requestId.length > 128 ||
    typeof p.confirmed !== 'boolean' ||
    (p.deferAfterEngineTurns !== undefined && typeof p.deferAfterEngineTurns !== 'boolean')
  ) {
    throwIpcError('INVALID_PARAMS', 'invalid plugin install confirmation');
  }
  return installConsentWindowBridge.resolve(
    senderId,
    p.requestId,
    p.confirmed,
    p.deferAfterEngineTurns ? { deferAfterEngineTurns: true } : undefined,
  );
}

export function tryResolveLocalPluginWindowReply(
  channel: 'ghosts:model-picker:resolve' | 'ghosts:form:resolve',
  event: IpcMainInvokeEvent,
  raw: unknown,
): Promise<unknown> | null {
  const id = (raw as { requestId?: unknown } | null)?.requestId;
  const kind = channel === 'ghosts:model-picker:resolve' ? 'picker' : 'form';
  if (typeof id !== 'string' || !id || id.length > 128 || !windowReplies.permits(event.senderFrame, kind, id)) {
    return null;
  }
  assertTrustedAppRendererEvent(event);
  return resolvePluginWindowReply(channel, raw, {
    document: event.senderFrame,
    replies: windowReplies,
    picker: (requestId, route, opts) => getGhostModelPicker().resolve(event.sender.id, requestId, route, opts),
    form: (requestId, answer) => getGhostFormDialogBridge()?.resolve(event.sender.id, requestId, answer) ?? false,
    forge: () => false,
  });
}

function trackInstallConsentRequester(contents: WebContents): void {
  if (trackedInstallConsentRequesters.has(contents)) return;
  trackedInstallConsentRequesters.add(contents);
  const requesterId = contents.id;
  const cancelPending = (): void => installConsentWindowBridge.cancelRequester(requesterId);
  onceWebContentsEvent(contents, 'destroyed', cancelPending);
  onWebContentsEvent(contents, 'render-process-gone', cancelPending);
  onWebContentsEvent(contents, 'did-start-navigation', (_event, _url, isSameDocument, isMainFrame) => {
    if (isMainFrame && !isSameDocument) cancelPending();
  });
}

export function createWindowGhostInstallConsentPrompt(
  contents: WebContents,
  onDecision?: (confirmed: boolean) => void,
): GhostInstallConsentPrompt {
  const buildTarget = () => {
    trackInstallConsentRequester(contents);
    const ownerStamp = getGhostOwnerPushStamp();
    return {
      id: contents.id,
      send: (payload: Parameters<typeof sendGhostContentsPush>[2]) => {
        if (contents.isDestroyed()) return false;
        sendGhostContentsPush(
          contents,
          GHOST_INSTALL_CONSENT_REQUEST_CHANNEL,
          payload,
          ownerStamp,
        );
        return true;
      },
      dismiss: (requestId: string) => {
        if (contents.isDestroyed()) return;
        sendGhostContentsPush(contents, GHOST_INSTALL_CONSENT_DISMISSED_CHANNEL, { requestId });
      },
    };
  };
  const prompt: GhostInstallConsentPrompt = (request) => {
    if (contents.isDestroyed()) return Promise.reject(new Error('窗口已关闭'));
    return installConsentWindowBridge.request(buildTarget(), request, { onDecision });
  };
  prompt.requestOutcome = (request) => {
    if (contents.isDestroyed()) return Promise.reject(new Error('窗口已关闭'));
    return installConsentWindowBridge.requestOutcome(buildTarget(), request, { onDecision });
  };
  return prompt;
}

function ensureForgeOidcInstallConfirmBridge() {
  return (
    getForgeOidcInstallConfirmBridge() ??
    initForgeOidcInstallConfirmBridge({
      sendToWindow: createForgeOidcInstallMainWindowSender<BrowserWindow>({
        getMainWindow: getDeepLinkMainWindow,
        isTrustedMainWindow: isTrustedAppRendererWindow,
        send: (window, payload) => {
          issuePluginReply(window.webContents, 'forge', payload.requestId, payload.ghostId, GHOST_CONFIRM_TIMEOUT_MS);
          sendGhostWindowPush(window, FORGE_OIDC_INSTALL_CONFIRM_CHANNEL, payload);
        },
      }),
      log,
    })
  );
}

export function getGhostConfirmSlot(): GhostConfirmSlot {
  if (!confirmSlotSingleton) {
    const bridge = ensureGhostConfirmDialogBridge();
    confirmSlotSingleton = new GhostConfirmSlot({
      beginOperation: id => pluginRetirement.begin(id),
      getGhost: findGhostForInstanceId,
      showConfirm: (params) => params.mobilePageId
        ? (mobilePluginPages?.confirm(params.mobilePageId, params) ?? Promise.reject(new Error('PLUGIN_PAGE_UNAVAILABLE')))
        : bridge.request({
          ghostId: params.ghostId,
          ghostName: params.ghostName,
          ...(params.iconDataUrl ? { iconDataUrl: params.iconDataUrl } : {}),
          body: params.body,
          confirmText: params.confirmText,
          cancelText: params.cancelText,
          danger: params.danger,
        }),
      log,
    });
  }
  return confirmSlotSingleton;
}

function isGhostConfirmHostWindowUrl(rawUrl: string): boolean {
  if (isMainShellWindowUrl(rawUrl)) return true;
  if (!rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.searchParams.get('secondaryWindow') !== '1') return false;
    parsed.searchParams.delete('secondaryWindow');
    return isMainShellWindowUrl(parsed.toString());
  } catch {
    return false;
  }
}

function selectGhostConfirmWindow(targetWebContentsId?: number): BrowserWindow | null {
  const hostWindows = BrowserWindow.getAllWindows().filter(
    (window) =>
      !window.isDestroyed() &&
      isTrustedAppRendererWindow(window) &&
      isGhostConfirmHostWindowUrl(window.webContents.getURL()),
  );
  if (targetWebContentsId !== undefined) {
    const exact = hostWindows.find((window) => window.webContents.id === targetWebContentsId);
    if (exact) return exact;
  }
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && hostWindows.includes(focused)) return focused;
  const shells = mainShellWindows();
  const visibleShell = shells.find((window) => window.isVisible() && !window.isMinimized());
  if (visibleShell) return visibleShell;
  if (shells[0]) return shells[0];
  const visibleHost = hostWindows.find((window) => window.isVisible() && !window.isMinimized());
  if (visibleHost) return visibleHost;
  return hostWindows[0] ?? null;
}

function ensureGhostConfirmDialogBridge(): GhostConfirmDialogBridge {
  return (
    getGhostConfirmDialogBridge() ??
    initGhostConfirmDialogBridge({
      sendToWindow: (payload, targetWebContentsId) => {
        const win = selectGhostConfirmWindow(targetWebContentsId);
        if (!win || win.isDestroyed()) return false;
        const contents = win.webContents;
        const ownerStamp = getGhostOwnerPushStamp();
        sendGhostContentsPush(contents, GHOST_CONFIRM_CHANNEL, payload, ownerStamp);
        return {
          windowId: contents.id,
          dismiss: (requestId: string) => {
            if (!contents.isDestroyed()) {
              sendGhostContentsPush(contents, GHOST_CONFIRM_DISMISSED_CHANNEL, { requestId }, ownerStamp);
            }
          },
          onClosed: (callback: () => void) => {
            const onGone = () => callback();
            const onNavigate = (_event: unknown, _url: string, isSameDocument: boolean, isMainFrame: boolean) => {
              if (isMainFrame && !isSameDocument) callback();
            };
            return subscribeWebContentsEvents(contents,
              ['destroyed', onGone, 'once'],
              ['render-process-gone', onGone],
              ['did-start-navigation', onNavigate],
            );
          },
        };
      },
      log,
    })
  );
}

function requestHostGhostConfirm(
  params: Omit<GhostConfirmPush, 'requestId'>,
  targetWebContentsId?: number,
): Promise<boolean> {
  return ensureGhostConfirmDialogBridge().request(params, targetWebContentsId);
}

let formSlotSingleton: GhostFormSlot | null = null;

export const GHOST_FORM_CHANNEL = 'ghosts:form-request';
export const GHOST_FORM_DISMISSED_CHANNEL = 'ghosts:form-dismissed';

function focusedTrustedWindow(): BrowserWindow | null {
  const win = BrowserWindow.getFocusedWindow();
  return win && !win.isDestroyed() && isTrustedAppRendererWindow(win) ? win : null;
}

export function getGhostFormSlot(): GhostFormSlot {
  if (!formSlotSingleton) {
    const bridge =
      getGhostFormDialogBridge() ??
      initGhostFormDialogBridge({
        deliver: (payload) => {
          const win = focusedTrustedWindow();
          if (!win) return null;
          const contents = win.webContents;
          const ownerStamp = getGhostOwnerPushStamp();
          issuePluginReply(contents, 'form', payload.requestId, payload.ghostId, GHOST_FORM_TIMEOUT_MS);
          sendGhostContentsPush(contents, GHOST_FORM_CHANNEL, payload, ownerStamp);
          return {
            windowId: contents.id,
            dismiss: (requestId) => {
              if (!contents.isDestroyed()) sendGhostContentsPush(contents, GHOST_FORM_DISMISSED_CHANNEL, { requestId }, ownerStamp);
            },
            onClosed: (callback) => {
              const onGone = () => callback();
              const onNavigate = (_event: unknown, _url: string, isSameDocument: boolean, isMainFrame: boolean) => {
                if (isMainFrame && !isSameDocument) callback();
              };
              return subscribeWebContentsEvents(contents,
                ['destroyed', onGone, 'once'],
                ['render-process-gone', onGone],
                ['did-start-navigation', onNavigate],
              );
            },
          };
        },
        log,
      });
    formSlotSingleton = new GhostFormSlot({
      beginOperation: id => pluginRetirement.begin(id),
      getGhost: findGhostForInstanceId,
      hasFocusedWindow: () => focusedTrustedWindow() !== null,
      showForm: (params) => bridge.request(params),
      log,
    });
  }
  return formSlotSingleton;
}

let modelPickerSingleton: GhostModelPicker | null = null;
export function attachGhostPageModelPicker(host: WebContents, guest: WebContents, instanceId: string, isCurrent: () => boolean): void {
  const ownerStamp = getGhostOwnerPushStamp();
  installGhostPageModelPicker({
    host, guest, instanceId,
    isCurrent: () => {
      const win = !host.isDestroyed() ? BrowserWindow.fromWebContents(host) : null;
      return isCurrent() && isGhostOwnerStampCurrent(ownerStamp) && !!win && isTrustedAppRendererWindow(win);
    },
    picker: getGhostModelPicker,
    issueReply: (requestId, current) => issuePluginReply(host, 'picker', requestId, instanceId, 90_000, current),
    push: (channel, payload) => sendGhostContentsPush(host, channel, payload, ownerStamp),
  });
}
export function getGhostModelPicker(): GhostModelPicker {
  return modelPickerSingleton ??= new GhostModelPicker({
    getGhost: findGhostForInstanceId,
    installation: ghostInstallMutationTargetFor,
    target: (ghostId, mobilePageId) => {
      if (mobilePageId) return mobilePluginPages?.modelPickerTarget(mobilePageId, ghostId) ?? null;
      const win = chooseModelPickerWindow(BrowserWindow.getFocusedWindow(), BrowserWindow.getAllWindows(),
        (w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized() && isTrustedAppRendererWindow(w));
      if (!win || win.isDestroyed()) return null;
      const contents = win.webContents, ownerStamp = getGhostOwnerPushStamp();
      let cleanup = () => {};
      return {
        id: contents.id,
        supportsRemoteRoutes: true,
        send: (request, cancel) => {
          if (contents.isDestroyed()) return false;
          const navigation = (_event: unknown, _url: string, sameDocument: boolean, mainFrame: boolean) => {
            if (mainFrame && !sameDocument) cancel();
          };
          cleanup = subscribeWebContentsEvents(contents,
            ['destroyed', cancel, 'once'],
            ['render-process-gone', cancel, 'once'],
            ['did-start-navigation', navigation],
          );
          issuePluginReply(contents, 'picker', request.requestId, ghostId, 90_000);
          sendGhostContentsPush(contents, 'ghosts:model-picker:request', request, ownerStamp);
          return true;
        },
        dismiss: (requestId) => {
          cleanup();
          if (!contents.isDestroyed()) sendGhostContentsPush(contents, 'ghosts:model-picker:dismissed', { requestId }, ownerStamp);
        },
      };
    },
    available: async route => {
      const owner = activeOwnerScopeKey();
      if (route.agentKind === 'acp') {
        const engines = route.agentDeviceId
          ? await readGhostAgentRemotePluginEngines?.(route.agentDeviceId).catch(() => []) ?? []
          : getPluginModelPickerPluginEngines();
        return owner === activeOwnerScopeKey() && isPluginEngineModelRouteAvailable(route, engines);
      }
      const { views, agents } = await readPluginModelRouteCatalog(route, {
        local: () => getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false, snapshotOnly: true }),
        remote: readGhostAgentRemoteViews, localAgents: getPluginModelPickerAgents,
      });
      return owner === activeOwnerScopeKey() && isPluginModelPickerRouteAvailable(route, views, agents);
    },
    listLocalDecisionModels: listDecisionPickerLocalModels,
    listRemoteDecisionModels: listDecisionPickerRemoteModels,
  });
}

function createGhostFileTransferProgress(id: string, callId?: string) {
  const report = getGhostPipeDispatcher().createHostProgress(id, callId);
  const keys: Record<string, string> = {
    '正在读取文件': 'reading', '正在上传': 'uploading', '正在保存文件': 'saving',
    '正在导入文件': 'importing', '文件处理结束': 'finished', '文件导入结束': 'importFinished',
  };
  return (bytes: number | undefined, total: number | undefined, message: string) =>
    report(bytes, total, keys[message] ? t(`settings.ghosts.fileTransfer.${keys[message]}`) : message);
}

let pickSlotSingleton: GhostPickSlot | null = null;

export function getGhostPickSlot(): GhostPickSlot {
  if (!pickSlotSingleton) {
    pickSlotSingleton = new GhostPickSlot({
      getPendingCallSignal: (id, callId) => getGhostPipeDispatcher().getPendingCallSignal(id, callId),
      holdCall: (id, callId, budget) => getGhostPipeDispatcher().holdCall(id, callId, budget),
      releaseCall: (id, callId) => getGhostPipeDispatcher().releaseCall(id, callId),
      getGhost: findGhostForInstanceId,
      getMutationTarget: ghostInstallMutationTargetFor,
      issueDirectory: async (id, selected, assertCurrent) => {
        const directory = await fs.promises.realpath(selected), managed = await fs.promises.realpath(app.getPath('userData'));
        const overlaps = (a: string, b: string) => { const relative = path.relative(a, b); return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)); };
        if (overlaps(directory, managed) || overlaps(managed, directory)) throw new Error('HOST_STORAGE_PROTECTED');
        return issueGhostPickedDirectory(id, directory, assertCurrent);
      },
      showDirectoryDialog: async ({ ghostName, purpose, ghostId, mobilePageId, fileAccess }) => {
        if (mobilePageId) {
          if (!mobilePluginPages) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
          return mobilePluginPages.chooseDirectory(mobilePageId, ghostId, purpose);
        }
        const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        if (!win || win.isDestroyed()) throw new Error('没有可挂靠的宿主窗口');
        const message = t(fileAccess ? 'settings.ghosts.perm.filesPickMessage' : 'settings.ghosts.pick.dialogMessage').replaceAll('{{name}}', () => ghostName);
        const result = await dialog.showOpenDialog(win, {
          title: t('settings.ghosts.pick.dialogTitle'),
          message: purpose ? `${message}\n${purpose}` : message,
          properties: ['openDirectory', 'createDirectory'],
        });
        if (result.canceled || result.filePaths.length === 0) return null;
        return fs.promises.realpath(result.filePaths[0]);
      },
      showFileDialog: async ({ ghostName, purpose, multiple, accept }) => {
        const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        if (!win || win.isDestroyed()) throw new Error('没有可挂靠的宿主窗口');
        const extensions = accept.flatMap(value => value.startsWith('.') ? [value.slice(1)] :
          value === 'image/*' ? ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'] :
          value === 'video/*' ? ['mp4', 'webm', 'mov'] : value === 'audio/*' ? ['mp3', 'wav', 'ogg', 'm4a'] :
          blobStore.extForMime(value) ? [blobStore.extForMime(value)!.slice(1)] :
          value === 'application/pdf' ? ['pdf'] : value === 'text/plain' ? ['txt'] : value === 'application/zip' ? ['zip'] : []);
        const result = await dialog.showOpenDialog(win, {
          title: ghostName, message: purpose ?? ghostName,
          properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
          ...(extensions.length ? { filters: [{ name: ghostName, extensions }] } : {}),
        });
        if (result.canceled) return null;
        return Promise.all(result.filePaths.map(file => fs.promises.realpath(file)));
      },
      importFiles: (ghostId, paths, input) => importPickedFiles({
        tempRoot: app.getPath('temp'),
        usageBytes: id => ledger.ghostDepositUsageBytes(id),
        progress: createGhostFileTransferProgress,
        importLibrary: (id, options) => getGhostLibrarySlot().importStream(id, options),
        deposit: async (id, filePath, mimeType, assertCurrent) => {
          const owner = activeOwnerScopeKey();
          const assertStillValid = () => {
            assertCurrent();
            if (isGhostBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('FILE_SELECTION_CANCELLED');
          };
          assertStillValid();
          return ingestMedia({ filePath, mimeType, isCache: false,
            refs: [{ refKind: 'ghost-deposit', refId: id, originKind: 'user' }],
            assertStillValid, refCompensationScope: captureMediaRefCompensationScope(owner),
          }, getDbClient().drizzle);
        },
      }, ghostId, paths, input),
      depositDir: (ghostId, dirAbs) =>
        getDirDepositVault().deposit({ ghostId, dirAbs, workdirAbs: null, userGranted: true }),
      recordPickedDir: recordGhostPickedDir,
      log,
    });
  }
  return pickSlotSingleton;
}

let workspaceSlotSingleton: GhostWorkspaceSlot | null = null;

export function getGhostWorkspaceSlot(): GhostWorkspaceSlot {
  if (!workspaceSlotSingleton) {
    workspaceSlotSingleton = new GhostWorkspaceSlot({
      getGhost: findGhostForInstanceId,
      getMutationTarget: ghostInstallMutationTargetFor,
      showDirectoryDialog: async ({ ghostName, purpose, ghostId, mobilePageId }) => {
        if (mobilePageId) {
          if (!mobilePluginPages) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
          return mobilePluginPages.chooseDirectory(mobilePageId, ghostId, purpose);
        }
        const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        if (!win || win.isDestroyed()) throw new Error('没有可挂靠的宿主窗口');
        const message = t('settings.ghosts.workspace.dialogMessage').replaceAll(
          '{{name}}',
          ghostName,
        );
        const result = await dialog.showOpenDialog(win, {
          title: t('settings.ghosts.workspace.dialogTitle'),
          message: purpose ? `${message}\n${purpose}` : message,
          properties: ['openDirectory', 'createDirectory'],
        });
        if (result.canceled || result.filePaths.length === 0) return null;
        return result.filePaths[0];
      },
      resolveCallContext: (callId) => getGhostCardService().inFlightCallInfoOf(callId),
      getSessionDirInfo: async (sessionId) => {
        const snapshot = await getSessionFsSnapshot(sessionId);
        if (!snapshot) return null;
        return { workingDir: snapshot.workingDir, remoteHostId: snapshot.remoteHostId };
      },
      statDir: async (dirAbs) => {
        try {
          const stat = await fs.promises.stat(dirAbs);
          return stat.isDirectory() ? 'ok' : 'not-directory';
        } catch (error) {
          return (error as NodeJS.ErrnoException)?.code === 'ENOTDIR'
            ? 'not-directory'
            : 'not-found';
        }
      },
      isInsideWorkdir: (dirAbs, workdirAbs) => {
        try {
          return isPathInsideDir(
            fs.realpathSync.native(workdirAbs),
            fs.realpathSync.native(dirAbs),
          );
        } catch {
          return false;
        }
      },
      confirmDir: async ({ ghostId, sessionId, dirAbs }) => {
        const bridge = getGhostGrantConfirmBridge();
        if (!bridge) {
          throw new Error('确认通道未就绪');
        }
        const decision = await bridge.request(sessionId, {
          ghostId,
          ghostName: findGhostForInstanceId(ghostId)?.manifest.name ?? ghostId,
          lane: 'workspace',
          items: [{ name: path.basename(dirAbs), absPath: dirAbs, size: 0, isDirectory: true }],
        });
        if (decision.confirmed) return { ok: true };
        return {
          ok: false,
          message:
            decision.reason === 'timeout'
              ? '确认超时:用户未在时限内响应,本次工作区会话请求已取消'
              : '用户拒绝了本次工作区会话请求,不要重试;如确有需要请先与用户沟通',
        };
      },
      log,
    });
  }
  return workspaceSlotSingleton;
}

export function setGhostWorkspaceSessionService(service: WorkspaceSessionService | null): void {
  getGhostWorkspaceSlot().setSessionService(service);
}

export type LibraryExtraDirSyncResult = 'granted' | 'not-granted' | 'superseded';
type LibraryExtraDirSyncFn = LibraryGrantWriter;
let libraryExtraDirSync: LibraryExtraDirSyncFn | null = null;
let libraryExtraDirOwnerGhostId: string | null = null;

export function setGhostLibraryExtraDirSync(sync: LibraryExtraDirSyncFn | null): void {
  libraryExtraDirSync = sync;
}

export function getFocusedGhostSessionId(): string | null {
  return ghostSessionFocusTracker.current();
}

function isLibraryCapableGhost(ghost: InstalledGhost | null | undefined): ghost is InstalledGhost {
  return Boolean(ghost && ghost.enabled !== false && ghost.manifest.library === true);
}

async function resolveLibraryCapableRoot(ghostId: string): Promise<string | null> {
  if (!isLibraryCapableGhost(findGhostForInstanceId(ghostId))) return null;
  const resolution = await getGhostLibraryBindingStore().resolveLibraryRoot(ghostId);
  if (resolution.kind === 'custom' && resolution.root === null) return null;
  return resolution.kind === 'custom' && resolution.root !== null
    ? resolution.root
    : ownerScopedUserDataPath('libraries', ghostId);
}

async function refreshMivoLibraryExtraDirGrant(): Promise<void> {
  const writer = libraryExtraDirSync;
  const check = currentPluginInteractionGuard() ?? requireCurrentPluginInteraction;
  check();
  if (!writer) return;
  const focused = ghostSessionFocusTracker.current();
  if (!focused) {
    await refreshPluginLibraryGrant(null, writer, check);
    return;
  }
  const ownerId = libraryExtraDirOwnerGhostId;
  const root = ownerId ? await resolveLibraryCapableRoot(ownerId) : null;
  check();
  if (!root) {
    libraryExtraDirOwnerGhostId = null;
    await refreshPluginLibraryGrant(null, writer, check);
    return;
  }
  await refreshPluginLibraryGrant(root, writer, check);
}

async function syncMivoLibraryExtraDirFromSlot(
  ghostId: string,
  root: string | null,
): Promise<LibraryExtraDirSyncResult> {
  const writer = libraryExtraDirSync;
  const check = currentPluginInteractionGuard() ?? requireCurrentPluginInteraction;
  check();
  if (!writer) return 'not-granted';
  if (root !== null && !isLibraryCapableGhost(findGhostForInstanceId(ghostId))) {
    return 'not-granted';
  }
  if (root === null) {
    if (libraryExtraDirOwnerGhostId !== null && libraryExtraDirOwnerGhostId !== ghostId) {
      return 'not-granted';
    }
    const result = await refreshPluginLibraryGrant(null, writer, check);
    if (result !== 'superseded') libraryExtraDirOwnerGhostId = null;
    return result === 'superseded' ? 'superseded' : 'not-granted';
  }
  const result = await refreshPluginLibraryGrant(root, writer, check);
  if (result === 'granted') libraryExtraDirOwnerGhostId = ghostId;
  return result;
}

let browserExtensionSlotSingleton: GhostBrowserExtensionSlot | null = null;

export function getGhostBrowserExtensionSlot(): GhostBrowserExtensionSlot {
  if (!browserExtensionSlotSingleton) {
    browserExtensionSlotSingleton = new GhostBrowserExtensionSlot({
      assertAdmission: () => { captureGhostMutationOwner(); },
      createNativeBinding: options => createNativeBinding({
        ...options,
        loadWindowsManifestReader: async () => {
          const native = await loadWindowsTaskbarNative().catch(() => null);
          return native?.readBrowserManifest?.bind(native);
        },
      }),
      getGhost: findGhostForInstanceId,
      sendToGhost: (ghostId, payload) => sendToGhostLogic(ghostId, payload),
      wake: async (ghostId) => {
        const ghost = findGhostForInstanceId(ghostId);
        if (!ghost) return false;
        return (await getGhostRuntime().spawn(ghost)).ok;
      },
      isVerifiedOfficial: (ghost) => {
        if (!app.isPackaged) return true;
        const load = loadGhostFirstPartyFactsForGhost(installedGhostStoragePart(ghost), 'runtime');
        return load.kind === 'ready' && isTrustedPublicMarketPackage(load.facts);
      },
      confirmNativeTakeover: async (ghost) => {
        const parent = getDeepLinkMainWindow();
        if (!parent || parent.isDestroyed() || !isTrustedAppRendererWindow(parent)) return false;
        const owner = activeOwnerScopeKey();
        const instanceId = installedGhostStoragePart(ghost);
        const approval = ghostInstallApprovalToken(ghost.approval);
        const confirmed = await confirmInWindow(parent, {
          title: t('settings.ghosts.detail.browserSwitchTitle'),
          message: t('settings.ghosts.detail.browserSwitchMessage').replaceAll('{{name}}', () => ghost.manifest.name),
          detail: t('settings.ghosts.detail.browserSwitchDetail')
            .replaceAll('{{instance}}', () => instanceId)
            .replaceAll('{{host}}', () => ghost.manifest.browserExtension!.nativeHost!.name),
          confirmText: t('commonUi.confirmDialog.confirm'),
          cancelText: t('commonUi.confirmDialog.cancel'),
          bringToFront: true,
        });
        const current = findGhostForInstanceId(instanceId);
        return confirmed && activeOwnerScopeKey() === owner && current?.enabled === true &&
          ghostInstallApprovalToken(current.approval) === approval;
      },
      policyDir: () => ownerScopedUserDataPath('browser-extension'),
      ownerScopeKey: () => activeOwnerScopeKey(),
      onOpenTask: (sessionId) => {
        if (!getDeepLinkMainWindow()) return false;
        openMainWindowSession(sessionId, { focus: true });
        return true;
      },
      log,
    });
  }
  return browserExtensionSlotSingleton;
}

let previewSlotSingleton: GhostPreviewSlot | null = null;

export const GHOST_PREVIEW_OPEN_CHANNEL = 'ghosts:preview-open';

export function getGhostPreviewSlot(): GhostPreviewSlot {
  if (!previewSlotSingleton) {
    previewSlotSingleton = new GhostPreviewSlot({
      getGhost: findGhostForInstanceId,
      focusedSessionId: () => ghostSessionFocusTracker.current(),
      openMobile: (pageId, ghostId, url) => mobilePluginPages?.present(pageId, ghostId, { kind: 'preview', url }) ?? false,
      broadcast: (payload) => {
        const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
        windows.forEach((window) => {
          sendGhostWindowPush(window, GHOST_PREVIEW_OPEN_CHANNEL, payload);
        });
        return windows.length > 0;
      },
      log,
    });
  }
  return previewSlotSingleton;
}

let taskViewSlotSingleton: GhostTaskViewSlot | null = null;

export const GHOST_TASK_VIEW_OPEN_CHANNEL = 'ghosts:task-view-open';

export function getGhostTaskViewSlot(): GhostTaskViewSlot {
  if (!taskViewSlotSingleton) {
    taskViewSlotSingleton = new GhostTaskViewSlot({
      getGhost: findGhostForInstanceId,
      focusedSessionId: () => ghostSessionFocusTracker.current(),
      consumeUserGesture: (id) => getGhostErrandSlot().consumeUserGesture(id),
      broadcast: (payload) => broadcastTaskViewOpen(
        BrowserWindow.getAllWindows(), payload,
        (window, push) => sendGhostWindowPush(window, GHOST_TASK_VIEW_OPEN_CHANNEL, push),
      ),
      usageActivation: (ghost, instanceId, source) => {
        const owner = getGhostOwnerPushStamp();
        if (!owner || ghost.approval.state !== 'approved') return undefined;
        return { eventId: randomUUID(), instanceId, kind: 'task-view', source, revision: ghost.approval.revision, owner };
      },
      log,
    });
  }
  return taskViewSlotSingleton;
}

let scheduleSlotSingleton: GhostScheduleSlot | null = null;

export const GHOST_SCHEDULE_DRAFT_CHANNEL = 'ghosts:schedule-draft';

export function getGhostScheduleSlot(): GhostScheduleSlot {
  if (!scheduleSlotSingleton) {
    scheduleSlotSingleton = new GhostScheduleSlot({
      getGhost: findGhostForInstanceId,
      sendToMobile: (pageId, payload, instanceId) => mobilePluginPages?.present(pageId, instanceId, {
        kind: 'schedule', name: payload.name, prompt: payload.prompt, intervalMs: payload.intervalMs,
        ...(payload.preRunPlugin ? { preRunPlugin: payload.preRunPlugin } : {}),
      }) ?? false,
      sendToWindow: (payload) => {
        const candidates = BrowserWindow.getAllWindows().filter(
          (window) => !window.isDestroyed() && isMainShellWindowUrl(window.webContents.getURL()),
        );
        const focused = BrowserWindow.getFocusedWindow();
        const win =
          focused && !focused.isDestroyed() && candidates.includes(focused)
            ? focused
            : candidates[0];
        if (!win) return false;
        win.webContents.send(GHOST_SCHEDULE_DRAFT_CHANNEL, payload);
        return true;
      },
      log,
    });
  }
  return scheduleSlotSingleton;
}

function getVideoProviderRegistry() {
  const registry = getCindyVideoProviderRegistry();
  if (!registry) return null;
  const xaiCatalogProvider = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
  const xaiCatalogProviderId = xaiCatalogProvider?.id;
  const xaiAliases = xaiCatalogProvider?.videoModels?.map((model) => model.id) ?? [];
  const routableXaiAliases = xaiCatalogProviderId
    ? xaiAliases.filter(
        (alias) => !registry.hasAlias(alias) || registry.hasAlias(alias, xaiCatalogProviderId),
      )
    : [];
  if (xaiCatalogProviderId && routableXaiAliases.some((alias) => !registry.hasAlias(alias))) {
    const providers = createXaiVideoProviders({
      modelAliases: routableXaiAliases,
      hasOAuthLogin: () => hasGrokOAuthLogin(),
      getAccessToken: () => getGrokAccessToken(),
      getCredentialGeneration: () => getGrokOAuthCredentialGeneration(),
      getOwnerScopeKey: () => activeOwnerScopeKey(),
      isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
      fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
      beforeDispatch: (model) => assertMediaModelStillEnabled('video', model),
      onAuthRejected: (failure) => invalidateXaiBridgeAuth(failure),
    });
    for (const provider of providers) registry.registerOrExtend(provider, xaiCatalogProviderId);
  }
  return registry;
}

function isVideoCatalogProviderReady(providerId: string): boolean {
  if (providerId === 'xd') return isXdGatewayProviderReady(providerId);
  if (providerId === 'xai') {
    return !isAppSessionBoundaryPending() && hasGrokOAuthLogin();
  }
  return false;
}

type LegacyCindyMediaAction = 'generate' | 'edit';

function isXdMediaModelExecutableForCatalog(
  kind: CindyCapabilityKind,
  modelId: string,
  action?: LegacyCindyMediaAction,
): boolean {
  if (kind === 'image') {
    if (action) {
      return isMediaModelExecutableForLegacyInput(
        modelId,
        action === 'edit' ? 'image.edit' : 'image.generate',
      );
    }
    return (
      isMediaModelExecutableForLegacyInput(
        modelId,
        'image.generate',
      ) ||
      isMediaModelExecutableForLegacyInput(modelId, 'image.edit')
    );
  }
  if (kind === 'video') {
    if (action) {
      return isMediaModelExecutableForLegacyInput(
        modelId,
        action === 'edit' ? 'video.image_to_video' : 'video.generate',
      );
    }
    return (
      isMediaModelExecutableForLegacyInput(modelId, 'video.generate') ||
      isMediaModelExecutableForLegacyInput(modelId, 'video.image_to_video')
    );
  }
  return true;
}

function getCatalogMediaConfig(
  kind: CindyCapabilityKind,
  action?: LegacyCindyMediaAction,
  selectedProviderId?: string,
): CindyMediaCatalogConfig {
  try {
    const imageRegistry = kind === 'image' ? getImageChannelRegistry() : null;
    const access = readModelDisableOverrides();
    const catalog = getActiveCatalog();
    const xdMediaModelIds = getXdGatewayModels()
      .filter((model) => model.mode === 'image_generation' || model.mode === 'video_generation')
      .map((model) => model.id);
    const orderedProviders =
      kind === 'embed'
        ? catalog.providers
        : [
            ...catalog.providers.filter((provider) => provider.id === 'xd'),
            ...catalog.providers.filter((provider) => provider.id !== 'xd'),
          ];
    const providers = selectedProviderId
      ? orderedProviders.filter((provider) => provider.id === selectedProviderId)
      : orderedProviders;
    const videoRegistry = kind === 'video' ? getVideoProviderRegistry() : null;
    return deriveCindyMediaConfig(
      providers,
      kind,
      (providerId, modelId) =>
        isProviderDisabled(access, providerId) ||
        (providerId === 'xd' && kind !== 'embed'
          ? isModelDisabledWithUniqueLegacyBasename(access, providerId, modelId, xdMediaModelIds)
          : isModelDisabled(access, providerId, modelId)) ||
        (providerId === 'xd' && !isXdMediaModelExecutableForCatalog(kind, modelId, action)) ||
        (kind === 'embed' && !isKnownEmbeddingModel(modelId)) ||
        (kind === 'image' && providerId !== 'xd' && !imageRegistry?.isProviderReady(providerId, modelId)) ||
        (kind === 'video' && !(videoRegistry?.hasAlias(modelId, providerId) ?? false)),
      kind === 'image'
        ? (providerId) =>
            providerId === 'xd' ? isXdGatewayProviderReady(providerId)
              : imageRegistry?.isProviderLegacyReady(providerId) ?? false
        : kind === 'video'
          ? isVideoCatalogProviderReady
          : isXdGatewayProviderReady,
      kind === 'image'
        ? (providerId) => providerId === 'xd' || (imageRegistry?.isProviderEditReady(providerId) ?? false)
        : undefined,
      kind === 'image' || kind === 'video'
        ? (providerId, modelId, defaultEnabled) =>
            isCatalogMediaModelVisible(providerId, modelId, defaultEnabled, undefined, kind)
        : undefined,
    );
  } catch (err) {
    log.warn(`read catalog ${kind} config failed, treating capability as unavailable`, {
      error: err instanceof Error ? err.message : String(err),
    });
    return { models: [], defaults: null };
  }
}

const getCatalogImageConfig = (
  action?: LegacyCindyMediaAction,
): ReturnType<typeof getCatalogMediaConfig> => getCatalogMediaConfig('image', action);
const getCatalogVideoConfig = (
  action?: LegacyCindyMediaAction,
): ReturnType<typeof getCatalogMediaConfig> => getCatalogMediaConfig('video', action);
const getCatalogEmbedConfig = (): ReturnType<typeof getCatalogMediaConfig> =>
  getCatalogMediaConfig('embed');

const MEDIA_PREFERENCE_PREFIX = 'media:';

function encodeMediaPreference(providerId: string, modelId: string): string {
  return `${MEDIA_PREFERENCE_PREFIX}${encodeURIComponent(providerId)}:${encodeURIComponent(modelId)}`;
}

function decodeMediaPreference(value: string): { providerId: string; modelId: string } | null {
  if (!value.startsWith(MEDIA_PREFERENCE_PREFIX)) return null;
  const encoded = value.slice(MEDIA_PREFERENCE_PREFIX.length);
  const separator = encoded.indexOf(':');
  if (separator <= 0 || separator === encoded.length - 1) return null;
  try {
    const providerId = decodeURIComponent(encoded.slice(0, separator));
    const modelId = decodeURIComponent(encoded.slice(separator + 1));
    return providerId && modelId ? { providerId, modelId } : null;
  } catch {
    return null;
  }
}

type CindyMediaPreferenceModel = CindyMediaCatalogConfig['models'][number] & {
  modelId: string;
  modelName: string;
  providerName: string;
  group: string;
  routing?: import('@cindy/model-providers').Provider['routing'];
};

interface CindyMediaPreferenceConfig {
  models: CindyMediaPreferenceModel[];
  defaults: { standard: string; draft: string; best: string } | null;
}

function getMediaPreferenceConfig(capability: GhostMediaCapability): CindyMediaPreferenceConfig {
  const kind = capability.startsWith('image.') ? 'image' : 'video';
  const coreCapability: MediaCapability =
    capability === 'video.edit' ? 'video.image_to_video' : capability;
  const providers = new Map(
    getActiveCatalog().providers.map((provider) => [provider.id, provider] as const),
  );
  const providerModels: CindyMediaPreferenceModel[] = selectExecutableCoreMediaModels(
    kind === 'video' ? listLocalProviderVideoModels(true) : listProviderMediaModels(),
    kind,
    (model) => supportsMediaCapability(model.modalities, coreCapability),
  ).map((model) => {
    const provider = providers.get(model.providerId);
    const providerName = provider?.name ?? model.providerId;
    return {
      id: encodeMediaPreference(model.providerId, model.id),
      modelId: model.id,
      label: model.name,
      modelName: model.name,
      providerId: model.providerId,
      providerName,
      group: providerName,
      ...(provider?.routing ? { routing: provider.routing } : {}),
      supportsEdit: supportsMediaCapability(model.modalities, kind === 'image' ? 'image.edit' : 'video.image_to_video'),
    };
  });
  const gatewayModels: CindyMediaPreferenceModel[] = selectExecutableCoreMediaModels(
    filterEnabledGatewayMediaModels(
      getXdGatewayModels(),
      coreCapability,
      readModelDisableOverrides(),
    ).filter((model) =>
      isCatalogMediaModelVisible(
        'xd',
        model.id,
        'defaultEnabled' in model ? model.defaultEnabled : undefined,
        undefined,
        kind,
      ),
    ),
    kind,
    (model) => isMediaModelExecutable(model.id, coreCapability),
  ).map((model) => {
    const provider = providers.get('xd');
    const providerName = provider?.name ?? 'Cindy AI';
    const modelName = model.name ?? model.id;
    return {
      id: encodeMediaPreference('xd', model.id),
      modelId: model.id,
      label: modelName,
      modelName,
      providerId: 'xd',
      providerName,
      group: providerName,
      ...(provider?.routing ? { routing: provider.routing } : {}),
      supportsEdit: isMediaModelExecutable(
        model.id,
        kind === 'image' ? 'image.edit' : 'video.image_to_video',
      ),
    };
  });
  const models = [...gatewayModels, ...providerModels];
  const standard = gatewayModels[0]?.id ?? providerModels[0]?.id;
  return {
    models,
    defaults: standard ? { standard, draft: standard, best: standard } : null,
  };
}

function resolveMediaPreferenceModel(
  config: CindyMediaPreferenceConfig,
  preference: string | undefined,
): CindyMediaPreferenceModel | null {
  if (!preference) return null;
  const exact = config.models.find((model) => model.id === preference);
  if (exact) return exact;
  if (decodeMediaPreference(preference)) return null;
  if (!preference.includes('/')) {
    const legacyXdMatches = config.models.filter(
      (model) =>
        model.providerId === 'xd' &&
        model.modelId.slice(model.modelId.lastIndexOf('/') + 1) === preference,
    );
    if (legacyXdMatches.length === 1) return legacyXdMatches[0]!;
  }
  return (
    config.models.find((model) => model.providerId === 'xd' && model.modelId === preference) ??
    config.models.find((model) => model.modelId === preference) ??
    null
  );
}

function resolveMediaPreferenceOrDefault(
  config: CindyMediaPreferenceConfig,
  preference: string | undefined,
): CindyMediaPreferenceModel | null {
  return (
    resolveMediaPreferenceModel(config, preference) ??
    resolveMediaPreferenceModel(config, config.defaults?.standard)
  );
}

function isProviderBlindCoreArt(ghost: InstalledGhost): boolean {
  return (
    ghost.manifest.id === 'cindy-art' &&
    supportsCindyVersion(ghost.manifest.version, '1.12.5') &&
    !supportsCindyVersion(ghost.manifest.version, '1.13.3')
  );
}

function collapseProviderBlindMediaModels<T extends { providerId: string }>(
  models: readonly T[],
  modelId: (model: T) => string,
): T[] {
  const grouped = new Map<string, T[]>();
  for (const model of models) {
    const id = modelId(model);
    const group = grouped.get(id) ?? [];
    group.push(model);
    grouped.set(id, group);
  }
  const selected: T[] = [];
  for (const group of grouped.values()) {
    const xd = group.find((model) => model.providerId === 'xd');
    selected.push(xd ?? group[0]!);
  }
  return selected;
}

function getGhostMediaPreferenceConfig(
  ghostId: string,
  capability: GhostMediaCapability,
): CindyMediaPreferenceConfig {
  const config = getMediaPreferenceConfig(capability);
  const ghost = getGhostManager()
    .list()
    .find((candidate) => candidate.manifest.id === ghostId);
  if (!ghost || !isProviderBlindCoreArt(ghost)) return config;
  const models = collapseProviderBlindMediaModels(config.models, (model) => model.modelId);
  const standard = models[0]?.id;
  return {
    models,
    defaults: standard ? { standard, draft: standard, best: standard } : null,
  };
}

async function getGhostConfigurableMediaModels(
  ghostId: string,
  type: GhostMediaModelType,
): Promise<GhostMediaModelsResult> {
  const ghost = findGhostForInstanceId(ghostId);
  if (!ghost || !ghost.enabled) {
    return { ok: false, errorCode: 'NOT_AVAILABLE', message: '插件当前不可用' };
  }
  const declared = ghost.manifest.cindy?.[type] ?? [];
  if (declared.length === 0) {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: `插件未声明 Cindy ${type} 能力`,
    };
  }
  try {
    const localVideoModels = type === 'video' ? listLocalProviderVideoModels(true) : [];
    const availability = await loadPluginMediaAvailability(type, localVideoModels.length, () =>
      listExecutableMediaModels([], { skipGateway: !getAppCapabilities().canUseCindyGateway, includeSharedImages: type === 'image' }),
    );
    const candidates = selectExecutableCoreMediaModels([...availability.models, ...localVideoModels], type)
      .filter((model) =>
        isCatalogMediaModelVisible(
          model.providerId,
          model.id,
          'defaultEnabled' in model ? model.defaultEnabled : undefined,
          undefined,
          type,
        ),
      );
    const models = isProviderBlindCoreArt(ghost)
      ? collapseProviderBlindMediaModels(candidates, (model) => model.id)
      : candidates;
    if (models.length === 0 && availability.unavailable.some((model) => model.retryable)) {
      return {
        ok: false,
        errorCode: 'NOT_AVAILABLE',
        message: '媒体调用说明暂时无法读取，请稍后重试',
      };
    }
    if (availability.unavailable.length > 0) {
      log.warn('plugin media catalog skipped unavailable models', {
        ghostId,
        type,
        unavailableModelCount: availability.unavailable.length,
      });
    }
    return {
      ok: true,
      type,
      models: models.map((model) => ({
        id: model.id,
        name: model.name ?? model.id,
        providerId: model.providerId,
        ...(model.modalities
          ? {
              modalities: {
                input: [...model.modalities.input],
                output: [...model.modalities.output],
              },
            }
          : {}),
      })),
      defaultModelId:
        models.find((model) => model.providerId === 'xd')?.id ?? models[0]?.id ?? null,
      defaultProviderId:
        models.find((model) => model.providerId === 'xd')?.providerId ??
        models[0]?.providerId ??
        null,
    };
  } catch (error) {
    log.warn('read plugin media model catalog failed', {
      ghostId,
      type,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, errorCode: 'NOT_AVAILABLE', message: '媒体模型目录暂不可用' };
  }
}

function getGhostConfiguredMediaModel(
  ghostId: string,
  capability: unknown,
): GhostCindyPreferenceResult {
  if (
    typeof capability !== 'string' ||
    !(GHOST_MEDIA_CAPABILITIES as readonly string[]).includes(capability)
  ) {
    return { ok: false, errorCode: 'INVALID_REQUEST', message: '未知的 Cindy 媒体能力' };
  }
  const mediaCapability = capability as GhostMediaCapability;
  const [type, action] = mediaCapability.split('.') as ['image' | 'video', 'generate' | 'edit'];
  const ghost = findGhostForInstanceId(ghostId);
  if (!ghost || !ghost.enabled) {
    return { ok: false, errorCode: 'NOT_AVAILABLE', message: '插件当前不可用' };
  }
  const declared = ghost.manifest.cindy?.[type] ?? [];
  if (!declared.includes(action)) {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: `插件未声明 Cindy ${mediaCapability} 能力`,
    };
  }

  const config = getGhostMediaPreferenceConfig(ghostId, mediaCapability);
  const selected = resolveMediaPreferenceOrDefault(config, undefined);
  if (!selected) {
    return {
      ok: false,
      errorCode: 'NOT_AVAILABLE',
      message: '当前没有可用的媒体模型',
    };
  }
  return {
    ok: true,
    capability: mediaCapability,
    modelId: selected.modelId,
    providerId: selected.providerId,
  };
}

function assertMediaModelStillEnabled(
  kind: 'image' | 'video',
  model: string,
  providerId?: string,
  action: LegacyCindyMediaAction = 'generate',
): void {
  const capability: GhostMediaCapability = `${kind}.${action}`;
  const available =
    providerId && kind === 'image' && providerId !== 'xd'
      ? getMediaPreferenceConfig(capability).models.some(
          (candidate) => candidate.providerId === providerId && candidate.modelId === model,
        )
      : getCatalogMediaConfig(kind, action, providerId).models.some(
          (candidate) =>
            candidate.id === model && (!providerId || candidate.providerId === providerId),
        );
  if (!available) {
    throw new Error(
      kind === 'image'
        ? '图像模型不可用(可能已停用或来源凭证未就绪),本次生成已取消'
        : '视频模型不可用(可能已停用或来源凭证未就绪),本次生成已取消',
    );
  }
}

function humanizeImageChannelError(err: unknown): never {
  const raw = err instanceof Error ? err.message : String(err);
  if (/api key not found/i.test(raw)) {
    throw new Error('图像能力不可用:尚未获得模型额度,请先在「设置 → 账号」登录飞书后重试');
  }
  throw err instanceof Error ? err : new Error(raw);
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

async function readImageFileAsDataUri(absPath: string): Promise<string> {
  const mime = IMAGE_MIME_BY_EXT[path.extname(absPath).toLowerCase()];
  if (!mime) throw new Error(`参考图格式不支持:${path.extname(absPath) || '(无扩展名)'}`);
  const bytes = await fs.promises.readFile(absPath);
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

function getGhostVideoCapabilities(
  model: string,
  providerId?: string,
): CindyVideoCapabilities | null {
  try {
    if (providerId) {
      const available = getMediaPreferenceConfig('video.generate').models.some(
        (candidate) => candidate.providerId === providerId && candidate.modelId === model,
      );
      if (!available) return null;
    }
    const registry = getVideoProviderRegistry();
    if (!registry || !registry.hasAny()) return null;
    if (providerId && !registry.hasAlias(model, providerId)) return null;
    const caps = registry.resolveByAlias(model).provider.capabilities;
    return {
      durations: caps.supportedDurations,
      resolutions: caps.supportedResolutions,
      ratios: caps.supportedRatios,
      fps: caps.supportedFps,
      maxImagesByRefMode: caps.maxImagesByRefMode,
      supportsAudio: caps.supportsAudio,
    };
  } catch {
    return null;
  }
}

function getGhostImageCapabilities(
  model: string,
  providerId?: string,
): CindyImageCapabilities | null {
  try {
    if (providerId === 'xd') return {};
    return {
      maxEditImages: resolveImageChannelForModel(model, 'edit', providerId).maxEditImages,
    };
  } catch {
    return null;
  }
}

const registeredCodexImageAccounts = new Set<string>();
const registeredByokImageAccounts = new Set<string>();
const registeredCustomImageAccounts = new Set<string>();
let imageChannelRegistrySingleton: ImageChannelRegistry | null = null;
function getImageChannelRegistry(): ImageChannelRegistry {
  if (!imageChannelRegistrySingleton) {
    const registry = new ImageChannelRegistry();
    const readXaiApiImageKey = (): string | null => {
      const provider = getActiveCatalog().providers.find(
        (candidate) => candidate.id === XAI_API_CUSTOM_PROVIDER_ID,
      );
      for (const agent of xaiApiOfficialRuntimeAgents(provider)) {
        const value = readCustomProviderKey(XAI_API_CUSTOM_PROVIDER_ID, agent)?.trim();
        if (value) return value;
      }
      return null;
    };
    const hasXaiApiImageKey = (): boolean =>
      getActiveCatalog().providers.some((provider) => provider.id === XAI_API_CUSTOM_PROVIDER_ID) &&
      readXaiApiImageKey() !== null;
    registry.register(
      'xai-api',
      createXaiImageChannel({
        hasApiKey: hasXaiApiImageKey,
        getApiKey: readXaiApiImageKey,
        hasOAuthLogin: () => false,
        getCredentialGeneration: () => 0,
        getOwnerScopeKey: () => activeOwnerScopeKey(),
        isOwnerBoundaryPending: () => isGhostBoundaryPending(),
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, 'xai-api'),
      }),
    );
    registry.register(
      'xai',
      createXaiImageChannel({
        hasOAuthLogin: () => hasGrokOAuthLogin(),
        getAccessToken: () => getGrokAccessToken(),
        getCredentialGeneration: () => getGrokOAuthCredentialGeneration(),
        getOwnerScopeKey: () => activeOwnerScopeKey(),
        isOwnerBoundaryPending: () => isGhostBoundaryPending(),
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: (model) => assertMediaModelStillEnabled('image', model),
        onAuthRejected: (failure) => invalidateXaiBridgeAuth(failure),
      }),
    );
    registry.register(
      'gemini',
      createGeminiImageChannel({
        credentialScope: () => {
          const id = geminiImageConnectionId();
          return JSON.stringify([activeOwnerScopeKey(), id, id && getProviderRouteCredentialRevision(id)]);
        },
        getApiKey: () => resolveGeminiImageKey(
          geminiImageConnectionId(),
          id => isProviderRouteMutationInProgress(id) || isProviderDisabled(readModelDisableOverrides(), id) ? undefined
            : getActiveCatalog().providers.find(provider => provider.id === id),
          readCustomProviderKey,
          () => getProviderSecretStore().get('gemini'),
        ),
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: model => {
          assertMediaModelStillEnabled('image', model);
          const id = geminiImageConnectionId();
          if (!id) return;
          const agent = geminiImageAgent(getActiveCatalog().providers.find(provider => provider.id === id));
          return getCustomProvider(id).then(config => {
            if (!savedGeminiRouteMatches(config, agent)) throw new Error('Gemini API 连接已变更，请重新选择连接');
            assertMediaModelStillEnabled('image', model);
          });
        },
      }),
    );
    const openaiImagesClient = createGatewayImageClient({
      getApiKey: () => getProviderSecretStore().get('openai-images'),
      logger: log,
      fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
      proxy: {
        baseUrl: 'https://api.openai.com',
        generatePath: '/v1/images/generations',
        editPath: '/v1/images/edits',
      },
      brandLabel: 'OpenAI',
      missingKeyMessage: 'OpenAI 图像 API key 未配置,请到「设置 → 模型供应商 → OpenAI」填入后重试',
      beforeDispatch: (model) => assertMediaModelStillEnabled('image', `openai/${model}`, 'openai'),
    });
    const stripOpenaiPrefix = (id: string) =>
      id.startsWith('openai/') ? id.slice('openai/'.length) : id;
    const hasOpenaiPlatformKey = () =>
      (getProviderSecretStore().get('openai-images')?.trim() ?? '') !== '';
    const codexImagesClient = createCodexImageChannel({
      hasOAuthLogin: hasCodexOAuthLoginReadOnly,
      getAuth: () => getCodexImageAuthBinding().getAuth(),
      onAuthFailure: async (failure) => {
        await getCodexImageAuthBinding().onAuthFailure(failure);
      },
      fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
      beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, 'openai'),
    });
    registry.register('openai', {
      imageProtocol: 'openai',
      ready: () => hasOpenaiPlatformKey() || codexImagesClient.ready(),
      generateImage: (params) =>
        hasOpenaiPlatformKey()
          ? openaiImagesClient.generateImage(
              {
                model: stripOpenaiPrefix(params.model),
                prompt: params.prompt,
                ...normalizeImageParameters('openai', params.model, params),
              },
              params.signal,
            )
          : codexImagesClient.generateImage(params),
      editImage: (params) =>
        hasOpenaiPlatformKey()
          ? openaiImagesClient.editImage(
              {
                model: stripOpenaiPrefix(params.model),
                prompt: params.prompt,
                imagePaths: params.imagePaths,
                ...normalizeImageParameters('openai', params.model, params),
              },
              params.signal,
            )
          : codexImagesClient.editImage(params),
    });
    imageChannelRegistrySingleton = registry;
  }
  const imageProviders = getActiveCatalog().providers;
  pruneDynamicImageChannels(
    imageChannelRegistrySingleton,
    imageProviders,
    registeredCodexImageAccounts,
    registeredByokImageAccounts,
    registeredCustomImageAccounts,
  );
  for (const provider of imageProviders) {
    if (!codexImageAccountKind(provider) || registeredCodexImageAccounts.has(provider.id)) continue;
    const providerId = provider.id;
    imageChannelRegistrySingleton.register(
      providerId,
      createAccountCodexImageChannel(providerId, () => getActiveCatalog().providers.find(p => p.id === providerId), {
        fetchImplementation: outboundFetch,
        beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, providerId),
      }),
    );
    registeredCodexImageAccounts.add(providerId);
  }
  registerByokImageChannels(
    imageChannelRegistrySingleton,
    imageProviders,
    registeredByokImageAccounts,
    (provider) => {
      const providerId = provider.id;
      return createByokImageChannel({
        brandLabel: provider.name,
        getApiKey: () => readByokCredential(providerId, 'image'),
        getBaseUrl: () => readByokInferenceBase(providerId),
        getSupportsEdit: () => {
          const current = getActiveCatalog().providers.find(
            (candidate) => candidate.id === providerId,
          );
          return (current?.imageModels ?? []).some(
            (model) => model.modalities?.input.includes('image') === true,
          );
        },
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, providerId),
        logger: log,
      });
    },
  );
  registerCustomImageChannels(
    imageChannelRegistrySingleton,
    imageProviders,
    registeredCustomImageAccounts,
    (providerId) => createCustomImageChannel({
      getProvider: () => getActiveCatalog().providers.find(provider => provider.id === providerId),
      readApiKey: agent => readCustomProviderKey(providerId, agent),
      getOwnerScopeKey: activeOwnerScopeKey,
      isOwnerBoundaryPending: isGhostBoundaryPending,
      fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
      beforeDispatch: model => assertMediaModelStillEnabled('image', model, providerId),
      logger: log,
    }),
  );
  return imageChannelRegistrySingleton;
}

function resolveImageChannelForModel(
  model: string,
  operation: 'generate' | 'edit' = 'generate',
  providerId?: string,
) {
  if (providerId) {
    const capability: MediaCapability = operation === 'edit' ? 'image.edit' : 'image.generate';
    const exact = getMediaPreferenceConfig(capability).models.find(
      (candidate) => candidate.providerId === providerId && candidate.modelId === model,
    );
    if (!exact) throw new Error('图像模型或来源不可用,本次生成已取消');
    if (operation === 'edit' && !exact.supportsEdit) {
      throw new Error(`图像来源 ${providerId} 不支持图像编辑,请在设置中选择支持编辑的来源`);
    }
    return getImageChannelRegistry().resolve(providerId, model);
  }
  const entry = getCatalogMediaConfig('image').models.find((m) => m.id === model);
  if (!entry) {
    const slash = model.indexOf('/');
    if (slash > 0) getImageChannelRegistry().resolve(model.slice(0, slash));
    throw new Error('图像模型不可用,本次生成已取消');
  }
  if (operation === 'edit' && !entry.supportsEdit) {
    throw new Error(`图像来源 ${entry.providerId} 不支持图像编辑,请在设置中选择支持编辑的来源`);
  }
  return getImageChannelRegistry().resolve(entry.providerId, model);
}

function customMediaAgents(provider: Provider, model: ProviderMediaModel, respectDisplaySwitch: boolean, capabilities: readonly MediaCapability[] = []): AgentKind[] {
  return declaredCustomMediaAgents(provider, model, capabilities).filter(agent => !respectDisplaySwitch ||
    isCatalogMediaModelVisible(provider.id, model.id, provider.models[agent]?.find(member => member.id === model.id && member.mode === model.mode)?.defaultEnabled, agent, model.mode === 'video_generation' ? 'video' : 'image'));
}

function listLocalProviderMediaModels(respectDisplaySwitch = false, capabilities: readonly MediaCapability[] = []) {
  const access = readModelDisableOverrides();
  return getActiveCatalog().providers.flatMap((provider) => {
    if (!provider.imageModels?.length || provider.id === 'xd' || isProviderDisabled(access, provider.id)) {
      return [];
    }
    const guideDriven = provider.source === 'user' && !provider.auth.native && ['apiKey', 'none'].includes(provider.auth.method);
    const channel = getImageChannelRegistry().readyChannel(provider.id);
    if (!guideDriven && !channel) return [];
    return provider.imageModels.flatMap((model) => {
      if (isModelDisabled(access, provider.id, model.id)) return [];
      const sourceAgents = guideDriven ? customMediaAgents(provider, model, respectDisplaySwitch, capabilities) : [];
      if (guideDriven && !sourceAgents.length) return [];
      const modelReady = channel !== undefined && channel.isModelReady?.(model.id) !== false;
      if (
        (!guideDriven && !modelReady) ||
        (respectDisplaySwitch && !guideDriven &&
          !isCatalogMediaModelVisible(provider.id, model.id, model.defaultEnabled, undefined, 'image'))
      ) {
        return [];
      }
      const supportsEdit = guideDriven ? sourceAgents.some(agent => provider.models[agent]?.find(candidate => candidate.id === model.id)?.modalities?.input.includes('image')) : channel?.supportsEdit !== false;
      const modalities = guideDriven ? {
        input: [...new Set(sourceAgents.flatMap(agent => provider.models[agent]?.find(candidate => candidate.id === model.id)?.modalities?.input ?? ['text']))],
        output: ['image'],
      } : model.modalities ?? {
        input: supportsEdit ? ['text', 'image'] : ['text'],
        output: ['image'],
      };
      if (!modalities.output.includes('image')) return [];
      const input = supportsEdit
        ? [...modalities.input]
        : modalities.input.filter((modality) => modality !== 'image');
      return [
        {
          id: model.id,
          name: model.name,
          providerId: provider.id,
          mode: 'image_generation' as const,
          ...(guideDriven ? { guideDriven, sourceAgent: model.sourceAgent && sourceAgents.includes(model.sourceAgent) ? model.sourceAgent : sourceAgents.length === 1 ? sourceAgents[0] : undefined, sourceAgents } : {}),
          imageProtocol: modelReady ? channel.imageProtocol : undefined,
          modalities: { input, output: [...modalities.output] },
          ...(model.officialDocs ? { officialDocs: model.officialDocs } : {}),
        },
      ];
    });
  });
}

function listLocalProviderVideoModels(respectDisplaySwitch = false, capabilities: readonly MediaCapability[] = []): ProviderMediaRuntimeModel[] {
  const access = readModelDisableOverrides();
  const registry = getVideoProviderRegistry();
  return getActiveCatalog().providers.flatMap((provider) => {
    if (
      provider.id === 'xd' ||
      isProviderDisabled(access, provider.id) ||
      (!isVideoCatalogProviderReady(provider.id) &&
        !(provider.source === 'user' && !provider.auth.native && ['apiKey', 'none'].includes(provider.auth.method)))
    ) {
      return [];
    }
    return (provider.videoModels ?? []).flatMap((model) => {
      const guideDriven = provider.source === 'user' && !provider.auth.native && ['apiKey', 'none'].includes(provider.auth.method);
      const sourceAgents = guideDriven ? customMediaAgents(provider, model, respectDisplaySwitch, capabilities) : [];
      if (
        (guideDriven && !sourceAgents.length) ||
        isModelDisabled(access, provider.id, model.id) ||
        (!guideDriven && (isCustomVideoProvider(provider)
          ? !resolveCustomVideoConnection(provider.id, model.id)
          : !registry?.hasAlias(model.id, provider.id))) ||
        (respectDisplaySwitch && !guideDriven &&
          !isCatalogMediaModelVisible(provider.id, model.id, model.defaultEnabled, undefined, 'video'))
      ) {
        return [];
      }
      const modalities = guideDriven ? {
        input: [...new Set(sourceAgents.flatMap(agent => provider.models[agent]?.find(candidate => candidate.id === model.id)?.modalities?.input ?? ['text']))],
        output: ['video'],
      } : model.modalities ?? {
        input: ['text', 'image'],
        output: ['video'],
      };
      if (!modalities.output.includes('video')) return [];
      return [
        {
          id: model.id,
          name: model.name,
          providerId: provider.id,
          mode: 'video_generation' as const,
          ...(guideDriven ? { guideDriven, sourceAgent: model.sourceAgent && sourceAgents.includes(model.sourceAgent) ? model.sourceAgent : sourceAgents.length === 1 ? sourceAgents[0] : undefined, sourceAgents } : {}),
          ...(isCustomVideoProvider(provider) && model.sourceAgent
            ? { videoProtocol: provider.routing[model.sourceAgent]?.videoApi }
            : provider.id === 'xai' ? { videoProtocol: 'xai-videos' as const } : {}),
          modalities: { input: [...modalities.input], output: [...modalities.output] },
          ...(model.officialDocs ? { officialDocs: model.officialDocs } : {}),
        },
      ];
    });
  });
}

async function resolveNativeVideoConnection(providerId: string, modelId: string): Promise<ProviderVideoConnection | null> {
  const registry = getVideoProviderRegistry();
  if (providerId !== 'xai' || !registry?.hasAlias(modelId, providerId) || !isVideoCatalogProviderReady(providerId)) return null;
  const owner = activeOwnerScopeKey();
  const generation = getGrokOAuthCredentialGeneration();
  const assertCurrent = () => {
    if (isGhostBoundaryPending() || activeOwnerScopeKey() !== owner ||
        getGrokOAuthCredentialGeneration() !== generation || !hasGrokOAuthLogin()) {
      throw new Error('视频来源或账号已改变，本次操作已停止；不要重新生成');
    }
  };
  let token = await getGrokAccessToken();
  assertCurrent();
  const headers = { Authorization: `Bearer ${token}` };
  return {
    baseUrl: 'https://api.x.ai/v1', headers,
    revision: createHash('sha256').update(JSON.stringify([providerId, modelId, owner, generation])).digest('hex'),
    requestModelId: registry.resolveByAlias(modelId).internalModel,
    assertCurrent,
    onAuthRejected: async failure => {
      const failedAccessToken = token;
      await invalidateXaiBridgeAuth({ ...failure, failedAccessToken });
      assertCurrent();
      token = await getGrokAccessToken();
      assertCurrent();
      headers.Authorization = `Bearer ${token}`;
      return token !== failedAccessToken;
    },
  };
}

function resolveCustomVideoConnection(providerId: string, modelId: string, agent?: AgentKind): ProviderVideoConnection | null {
  const options = {
    getProvider: () => getActiveCatalog().providers.find(provider => provider.id === providerId),
    readApiKey: (agent: AgentKind) => readCustomProviderKey(providerId, agent),
    isOwnerBoundaryPending: () => isGhostBoundaryPending(),
  };
  const selection = agent ? { agent } : undefined;
  const binding = resolveCustomMediaConnection(options, modelId, 'video', selection);
  if (!binding) return null;
  const owner = activeOwnerScopeKey();
  const revision = videoConnectionRevision(providerId, modelId, binding);
  return {
    baseUrl: binding.baseUrl,
    headers: binding.headers,
    revision,
    assertCurrent: () => {
      const current = resolveCustomMediaConnection(options, modelId, 'video', selection);
      if (isGhostBoundaryPending() || owner !== activeOwnerScopeKey() || !current ||
          revision !== videoConnectionRevision(providerId, modelId, current)) {
        throw new Error('视频连接或账号已改变，本次操作已停止；请恢复原连接后查询原任务');
      }
    },
  };
}

configureProviderMediaRuntime({
  async generateSharedSubscriptionImage(request, assertAllowed, signal) {
    const { providerId, model, prompt, size, aspectRatio, quality, resolution, nativeParameters } = request;
    const beforeDispatch = () => {
      assertAllowed();
      const provider = getActiveCatalog().providers.find(candidate => candidate.id === providerId);
      if (!provider || !canShareSubscriptionImage(provider, model)
        || !listLocalProviderMediaModels(false, ['image.generate']).some(candidate =>
          candidate.providerId === providerId && candidate.id === model)) {
        throw new Error('SHARED_IMAGE_UNAVAILABLE');
      }
    };
    beforeDispatch();
    const remoteAuth = await getCodexImageAuthBinding().acquireAuth?.(providerId, model, true);
    if (!remoteAuth) throw new Error('SHARED_IMAGE_UNAVAILABLE');
    try {
      const channel = createCodexImageChannel({
        providerId,
        hasOAuthLogin: () => true,
        getAuth: remoteAuth.getAuth,
        onAuthFailure: async failure => { await remoteAuth.onAuthFailure(failure); },
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: () => { beforeDispatch(); remoteAuth.assertDispatchable(); },
      });
      return decodeImageResponse(await channel.generateImage({ model, prompt, size, aspectRatio, quality, resolution, nativeParameters, signal }));
    } finally {
      remoteAuth.release();
    }
  },
  guideTarget: target => mediaGuideTarget(getActiveCatalog().providers.find(provider => provider.id === target.providerId), target),
  guideProtocol: target => {
    const provider = getActiveCatalog().providers.find(provider => provider.id === target.providerId);
    if (provider && isCustomMediaGuideProvider(provider)) return customMediaGuideProtocol(provider, target.modelId, target.agent);
    return customMediaGuideProtocol(provider, target.modelId, target.agent) ??
      (provider?.imageModels?.some(model => model.id === target.modelId)
        ? getImageChannelRegistry().protocolForProvider(target.providerId)
        : target.providerId === 'xai' ? 'xai-videos' : undefined);
  },
  resolveHttpConnection: (providerId, modelId, capability, agent) => {
    const kind = capability.startsWith('image.') ? 'image' : 'video';
    const options = {
      getProvider: () => getActiveCatalog().providers.find(provider => provider.id === providerId),
      readApiKey: (runtime: AgentKind) => readCustomProviderKey(providerId, runtime),
      isOwnerBoundaryPending: () => isGhostBoundaryPending(),
    };
    const declaration = options.getProvider()?.models[agent]?.find(model => model.id === modelId);
    if (!declaration || !supportsMediaCapability(declaration.modalities ?? { input: ['text'], output: [kind] }, capability)) return null;
    const binding = resolveCustomMediaConnection(options, modelId, kind, { guideDriven: true, agent });
    if (!binding) return null;
    const owner = activeOwnerScopeKey();
    const revision = videoConnectionRevision(providerId, modelId, binding);
    return { baseUrl: binding.baseUrl, headers: binding.headers, revision, imageProtocol: binding.imageProtocol,
      assertCurrent: () => {
        const current = resolveCustomMediaConnection(options, modelId, kind, { guideDriven: true, agent });
        if (isGhostBoundaryPending() || owner !== activeOwnerScopeKey() || !current ||
            revision !== videoConnectionRevision(providerId, modelId, current)) throw new Error('媒体连接或账号已改变，请恢复原连接后查询原任务；不要重新生成');
      },
    };
  },
  guideScope: target => {
    const provider = getActiveCatalog().providers.find(provider => provider.id === target.providerId);
    return mediaGuideScope(provider, target);
  },
  resolveVideoConnection: (providerId, modelId, agent) => providerId === 'xai'
    ? resolveNativeVideoConnection(providerId, modelId)
    : resolveCustomVideoConnection(providerId, modelId, agent),
  listModels: capabilities => listLocalProviderMediaModels(true, capabilities),
  listVideoModels: capabilities => listLocalProviderVideoModels(true, capabilities),
  listExecutableModels: () => listLocalProviderMediaModels(false),
  listExecutableVideoModels: () => listLocalProviderVideoModels(false),
  invoke: async (request) => {
    if (request.capability !== 'image.generate' && request.capability !== 'image.edit') {
      throw new Error('当前第三方 Provider 执行通道不支持该媒体能力');
    }
    const operation = request.capability === 'image.edit' ? 'edit' : 'generate';
    const channel = resolveImageChannelForModel(request.modelId, operation, request.providerId);
    if (
      operation === 'edit' &&
      channel.maxEditImages !== undefined &&
      request.imagePaths.length > channel.maxEditImages
    ) {
      throw new Error(`当前图像来源最多支持 ${channel.maxEditImages} 张参考图`);
    }
    const response =
      operation === 'edit'
        ? await channel.editImage({
            model: request.modelId,
            prompt: request.prompt,
            imagePaths: request.imagePaths,
            ...normalizeImageParameters(channel.imageProtocol, request.modelId, request),
            signal: request.signal,
          })
        : await channel.generateImage({
            model: request.modelId,
            prompt: request.prompt,
            ...normalizeImageParameters(channel.imageProtocol, request.modelId, request),
            signal: request.signal,
          });
    const first = response.data[0];
    if (!first?.b64_json && first?.url) return { url: first.url };
    return decodeImageResponse(response);
  },
});

function getPluginOneshotModelSelection(
  ghostId: string,
): { providerId?: string; agentKind: AgentKind; model: string } | null {
  const config = getPluginTaskDefaults(ghostId) ?? {};
  if (config.modelGroup) {
    for (const candidate of localRouteCandidatesInPickOrder(config.modelGroup)) {
      if (candidate.agentKind === 'pi') {
        const resolved = resolveOneshotCatalogModel(
          getActiveCatalog(),
          readModelDisableOverrides(),
          candidate.model,
          [candidate.providerId, ...readProviderOrder()],
          hasOneshotProviderCredential,
        );
        if (resolved && resolved.providerId === candidate.providerId) return resolved;
        continue;
      }
      return {
        agentKind: candidate.agentKind === 'cc' ? 'claude-code' : candidate.agentKind,
        model: candidate.model,
        providerId: candidate.providerId,
      };
    }
  }
  if (config.agentKind === 'acp') return null;
  if (!config.model || config.agentDeviceId) return null;
  if (!config.agentKind || config.agentKind === 'pi') {
    const resolved = resolveOneshotCatalogModel(
      getActiveCatalog(),
      readModelDisableOverrides(),
      config.model,
      config.providerId ? [config.providerId, ...readProviderOrder()] : readProviderOrder(),
      hasOneshotProviderCredential,
    );
    if (resolved && (!config.providerId || resolved.providerId === config.providerId)) return resolved;
  }
  return {
    agentKind: config.agentKind === 'cc' ? 'claude-code' : (config.agentKind ?? 'codex'),
    model: config.model,
    ...(config.providerId ? { providerId: config.providerId } : {}),
  };
}

function isGhostBoundaryPending(): boolean {
  return isAppSessionBoundaryPending();
}

export function getGhostCindySlot(): GhostCindySlot {
  if (!cindySlotSingleton) {
    cindySlotSingleton = new GhostCindySlot({
      getGhost: findGhostForInstanceId,
      isSharedGuestCall: (ghostId, callId) =>
        isPluginHostToolSharedGuestCaller(ghostId, callId, getPendingGhostCallLookup(), isSharedGuestTurnActive),
      getOwnerScopeKey: () => activeOwnerScopeKey(),
      isOwnerBoundaryPending: () => isGhostBoundaryPending(),
      dispatchMediaRequest: createPluginMediaRequester({
        getSettlementObserver: getVideoSettlementObserver,
        getConnection: () => resolveGatewayConnection('xd'),
        allowsModel: (model, operation) => {
          const models = getXdGatewayModels();
          const access = readModelDisableOverrides();
          if (operation === 'audio.speech' || operation === 'audio.transcribe') {
            const mode = operation === 'audio.speech' ? 'audio_speech' : 'audio_transcription';
            const audioModels = models.filter(candidate => candidate.mode === mode);
            return !isProviderDisabled(access, 'xd')
              && audioModels.some(candidate => candidate.id === model && candidate.availability === 'available')
              && !isModelDisabledWithUniqueLegacyBasename(access, 'xd', model, audioModels.map(candidate => candidate.id));
          }
          const kind = operation === 'image.generate' ? 'image' : 'video';
          const capability = kind === 'image' ? 'image.generate' : 'video.generate';
          return filterEnabledGatewayMediaModels(models, capability, access).some(candidate =>
            candidate.id === model && isCatalogMediaModelVisible('xd', model, candidate.defaultEnabled, undefined, kind));
        },
        getGuide: model => fetchMediaInvocationGuide(model),
        prepareBilling: async input => (await import('../usage/gatewayMediaBilling.js')).prepareGatewayMediaBilling(input),
        send: outboundFetch,
      }),
      evaluate: (...args) => callEvaluate(...args),
      readEvaluationImage: (...args) => readEvaluationImageFile(...args),
      invokeMedia: async ({ imagePaths, imageRefs, sessionId, assertCurrent, ...request }) => {
        assertCurrent();
        const maker = sessionId ? (await loadMakerHost()).getMakerIfReady() : undefined;
        assertCurrent();
        const session = sessionId ? maker?.getSession(sessionId) : undefined;
        const turnGeneration = session?.getTurnGeneration();
        const video = request.kind.endsWith('video');
        assertMediaModelStillEnabled(video ? 'video' : 'image', request.model,
          request.providerId, request.kind.startsWith('edit_') ? 'edit' : 'generate');
        const images = video
          ? await readRefImagesWithinBudget(imagePaths, readImageFileAsDataUri, request.refMode ?? 'first_and_last_frame')
          : imageRefs;
        assertCurrent();
        const source = video ? getVideoProviderRegistry()?.resolveByAlias(request.model) : undefined;
        const defaults = source ? { ...source.provider.capabilities.defaults,
          audioDefault: source.provider.capabilities.audioDefault } : undefined;
        const input = { ...request, ...(images.length ? { images } : {}),
          ...(defaults ? { videoDefaults: defaults } : {}) };
        let response: unknown;
        const downloadContext = session ? createMediaDownloadContext(session, () =>
          maker?.getSession(session.id) === session && session.getTurnGeneration() === turnGeneration) : undefined;
        const result = await invokeLegacyMedia(input, {
          callCore: (operation, context) => callCindyMedia(operation, context, sessionId, value => { response = value; }, getVideoSettlementObserver()),
          downloadContext,
          assertCurrent, timeoutMs: (source ? source.expectedSeconds * 3 : 600) * 1000,
        }).catch(humanizeImageChannelError).finally(() => downloadContext?.dispose?.());
        assertCurrent();
        const parsed = blobStore.parseBlobUrl(result.url);
        if (!parsed) throw new Error('Core 媒体结果地址不合法');
        const info = await ledger.getBlobInfo(parsed.hash, getDbClient().drizzle);
        assertCurrent();
        if (!info || info.ext !== parsed.ext) throw new Error('Core 媒体结果缺少入仓记录');
        const dims = video ? null : probeImageSize(await fs.promises.readFile(blobStore.resolveSafe(result.url).absPath));
        assertCurrent();
        return { url: result.url, hash: parsed.hash, ...info, ...(dims ?? {}),
          ...(defaults ? { videoParams: legacyVideoReceipt(input, defaults, response) } : {}) };
      },
      imageCapabilities: getGhostImageCapabilities,
      videoCapabilities: getGhostVideoCapabilities,
      getOneshotModelSelection: getPluginOneshotModelSelection,
      getImageConfig: getCatalogImageConfig,
      getVideoConfig: getCatalogVideoConfig,
      getEmbedConfig: getCatalogEmbedConfig,
      embedText: async ({ texts, model, inputType, dimensions, timeoutMs }) => {
        const { ensureEmbeddingServiceForPluginVector } =
          await import('../embedding-host/index.js');
        if (!isKnownEmbeddingModel(model)) {
          throw new Error(`未知的向量模型 ${model}(不在 embedding catalog 内)`);
        }
        const res = await ensureEmbeddingServiceForPluginVector().embedSync(texts, {
          modelId: model,
          ...(inputType !== undefined ? { inputType } : {}),
          ...(dimensions !== undefined ? { dimensions } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return { embeddings: res.embeddings, modelUsed: res.modelUsed };
      },
      embedDocuments: async ({ documents, model, inputType, dimensions, timeoutMs }) => {
        const { ensureEmbeddingServiceForPluginVector } =
          await import('../embedding-host/index.js');
        if (!isKnownEmbeddingModel(model)) {
          throw new Error(`未知的向量模型 ${model}(不在 embedding catalog 内)`);
        }
        const res = await ensureEmbeddingServiceForPluginVector().embedDocumentsSync(documents, {
          modelId: model,
          ...(inputType !== undefined ? { inputType } : {}),
          ...(dimensions !== undefined ? { dimensions } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return { embeddings: res.embeddings, modelUsed: res.modelUsed };
      },
      getInflightLimit: (ghostId) => readGhostCindyInflightLimit(ghostId),
      searchWeb: (params) => getCindyProxySearchService().search(params),
      isModelAccessReady,
      isModelAccessTransientlyUnavailable,
      oneshotText: async ({ prompt, maxTokens, timeoutMs, route, signal }) => {
        signal?.throwIfAborted();
        const ownerScope = activeOwnerScopeKey();
        const deadline = performance.now() + timeoutMs;
        const ready = await makerStartupGate.wait(timeoutMs, signal);
        signal?.throwIfAborted();
        if (!ready) {
          return { ok: false, reason: 'timeout', message: '快问快答超时,请稍后再试' };
        }
        const [{ requestUtilityText }, { getMaker }] = await Promise.all([
          import('../utility-model/oneShotCandidates.js'),
          import('../maker-host/index.js'),
        ]);
        const remainingMs = Math.floor(deadline - performance.now());
        signal?.throwIfAborted();
        if (remainingMs <= 0) return { ok: false, reason: 'timeout', message: '快问快答超时,请稍后再试' };
        if (isAppSessionBoundaryPending() || ownerScope !== activeOwnerScopeKey()) {
          return { ok: false, reason: 'failed', message: 'ACCOUNT_CHANGED' };
        }
        const r = await requestUtilityText(getMaker(), prompt, {
          source: 'plugin-text',
          maxTokens,
          timeoutMs: remainingMs,
          ...(signal ? { signal } : {}),
          ...(route
            ? {
                ...(route.providerId ? { providerId: route.providerId } : {}),
                agentKind: route.agentKind,
                model: route.model,
                disableReasoning: true,
              }
            : {}),
        });
        if (r.ok) {
          return { ok: true, text: r.text, model: `${r.providerId}/${r.model}` };
        }
        log.warn('ghost oneshot_text utility chain failed', {
          reason: r.reason,
          attempts: r.attempts.map((a) => `${a.providerId}/${a.model}:${a.reason}`),
        });
        if (r.reason === 'no_candidate') {
          return {
            ok: false,
            reason: 'no_candidate',
            providerId: r.attempts[0]?.providerId,
            message: '当前没有可用的快速通道模型(用户未配置或凭证不可用),请如实告知用户并优雅降级',
          };
        }
        if (r.reason === 'timeout') {
          return { ok: false, reason: 'timeout', message: '快问快答超时,请稍后再试' };
        }
        return { ok: false, reason: 'failed', message: '快速通道各候选均失败,请稍后再试' };
      },
      resolveOneshotModel: (modelId) =>
        resolveOneshotCatalogModel(
          getActiveCatalog(),
          readModelDisableOverrides(),
          modelId,
          readProviderOrder(),
          hasOneshotProviderCredential,
        ),
      getPendingCallSignal: (ghostId, callId) => getGhostPipeDispatcher().getPendingCallSignal(ghostId, callId),
      holdPipeCall: (ghostId, callId, budgetMs) =>
        getGhostPipeDispatcher().holdCall(ghostId, callId, budgetMs),
      releasePipeCall: (ghostId, callId) => getGhostPipeDispatcher().releaseCall(ghostId, callId),
      claimPipeCall: (ghostId, callId, callerTool, binding, requestKey) =>
        getGhostPipeDispatcher().claimPendingCall(ghostId, callId, callerTool, binding, requestKey),
      settlePipeCallClaim: (ghostId, callId, callerTool, binding, requestKey, allowRetry) =>
        getGhostPipeDispatcher().settlePendingCallClaim(
          ghostId,
          callId,
          callerTool,
          binding,
          requestKey,
          allowRetry,
        ),
      videoExpectedSeconds: (model) => {
        try {
          const registry = getVideoProviderRegistry();
          if (!registry || !registry.hasAny()) return null;
          return registry.resolveByAlias(model).expectedSeconds;
        } catch {
          return null;
        }
      },
      resolveOwnedMedia: async (ghostId, hash, ownerScopeKey) => {
        const assertOwnerScopeCurrent = (): void => {
          if (isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) {
            throw new Error('媒体任务期间账号已切换,本次结果已丢弃');
          }
        };
        assertOwnerScopeCurrent();
        const db = getDbClient().drizzle;
        const canRead = await ledger.ghostCanRead(hash, ghostId, db);
        assertOwnerScopeCurrent();
        if (!canRead) return null;
        const info = await ledger.getBlobInfo(hash, db);
        assertOwnerScopeCurrent();
        if (!info) return null;
        let absPath: string;
        try {
          absPath = blobStore.resolveHashRef(hash, info.ext).absPath;
        } catch {
          return null;
        }
        assertOwnerScopeCurrent();
        return { absPath, url: blobStore.blobUrl(hash, info.ext) };
      },
      saveGhostMedia: async ({ ghostId, media, ownerScopeKey, label, callId }) => {
        const assertOwnerScopeCurrent = (): void => {
          if (isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) {
            throw new Error('媒体任务期间账号已切换,本次结果已丢弃');
          }
        };
        assertOwnerScopeCurrent();
        const db = getDbClient().drizzle;
        const refId = randomUUID();
        await withMediaRefCompensation({
          scope: captureMediaRefCompensationScope(ownerScopeKey), refIds: [refId],
          perform: async () => {
            assertOwnerScopeCurrent();
            await ledger.addRef({
              id: refId, hash: media.hash, refKind: 'ghost-gallery', refId: ghostId,
              originKind: 'ghost', originId: ghostId, ...(label ? { label } : {}),
            }, db);
            assertOwnerScopeCurrent();
          },
          compensate: id => ledger.removeRefById(id, db),
        });
        assertOwnerScopeCurrent();
        recordGhostCallMedia(ghostId, callId, media.url);
        return { url: media.url, hash: media.hash, ext: media.ext };
      },
      sniffDepositMime: (buffer) => {
        const sniffed = sniffMediaMime(buffer);
        return sniffed && supportedMime(sniffed) ? sniffed : null;
      },
      depositMedia: async ({ ghostId, buffer, mimeType, label }) => {
        const ownerScopeKey = activeOwnerScopeKey();
        const assertOwnerScopeCurrent = (): void => {
          if (isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) {
            throw new Error('媒体任务期间账号已切换,本次结果已丢弃');
          }
        };
        assertOwnerScopeCurrent();
        const db = getDbClient().drizzle;
        const r = await ingestMedia(
          {
            buffer,
            mimeType,
            isCache: false,
            refs: [
              {
                refKind: 'ghost-deposit',
                refId: ghostId,
                originKind: 'user',
                ...(label ? { label } : {}),
              },
            ],
            assertStillValid: assertOwnerScopeCurrent,
            refCompensationScope: captureMediaRefCompensationScope(ownerScopeKey),
          },
          db,
        );
        return {
          url: r.url,
          hash: r.hash,
          ext: r.ext,
          bytes: r.bytes,
          deduplicated: r.deduplicated,
        };
      },
      depositUsageBytes: (ghostId) => ledger.ghostDepositUsageBytes(ghostId),
      releaseDeposit: ({ ghostId, hash }) => ledger.removeGhostDepositRef({ hash, ghostId }),
      log,
    });
  }
  return cindySlotSingleton;
}

let ghostOauthManagerSingleton: GhostOauthAccountManager | null = null;
const ghostOauthOwnerReconciliationGate = createGhostOauthOwnerReconciliationGate();

function ghostOauthMutationLockPath(ghostId: string): string {
  return ownerScopedUserDataPath('ghost-install-state', '.oauth-locks', `${ghostId}.lock`);
}

function withActiveOwnerGhostOauthMutationLock<T>(
  ghostId: string,
  task: () => Promise<T> | T,
): Promise<T> {
  const ownerScope = activeOwnerScopeKey();
  return withGhostOauthMutationLock(
    ownerScope,
    ghostId,
    ghostOauthMutationLockPath(ghostId),
    async () => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) {
        throw new Error('Plugin OAuth owner boundary changed before mutation');
      }
      return task();
    },
  );
}

async function relocateGhostAccountReuseReferences(from: string, to: string | null): Promise<void> {
  const release = beginGhostMutation();
  try {
    const targets = listGhostAccountReferenceKeys(getGhostManager().list().map(installedGhostStoragePart));
    await getGhostSavedCredentialManager().relocateSourceReferences(from, to, targets);
    await getGhostOauthAccountManager().relocateSourceReferences(from, to, targets);
  } catch {
    throwIpcError('INTERNAL', 'Unable to update Plugin account reuse references');
  } finally { release(); }
}

export async function reconcileGhostOauthAccountsForActiveOwner(): Promise<boolean> {
  const ownerScope = activeOwnerScopeKey();
  return ghostOauthOwnerReconciliationGate.run(ownerScope, async () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) return false;
    const oauthManager = getGhostOauthAccountManager();
    let retryPending = false;
    for (const ghost of getGhostManager().list()) {
      const vaultId = installedGhostStoragePart(ghost);
      await withActiveOwnerGhostOauthMutationLock(vaultId, () => {
        if (activeOwnerScopeKey() !== ownerScope) {
          throw new Error('Plugin OAuth owner changed during reconciliation');
        }
        const reconciliation = oauthManager.reconcileAccountsForInstalledManifestWithResult(
          ghost.manifest,
          vaultId,
        );
        if (reconciliation.retryPending) retryPending = true;
      });
    }
    return !retryPending && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScope;
  });
}

function ghostReusableConnectionSource(instanceKey: string) {
  if (isGhostBoundaryPending()) return null;
  const ghost = findGhostForInstanceId(instanceKey);
  return ghost?.enabled && ghost.approval?.state === 'approved' && isGhostAvailableForActiveSession(instanceKey)
    ? { instanceKey, name: ghost.manifest.name, manifest: ghost.manifest } : null;
}

function ghostReusableConnectionSources() {
  return isGhostBoundaryPending() ? [] : getGhostManager().list().flatMap(installed => {
    const source = ghostReusableConnectionSource(installedGhostStoragePart(installed));
    return source ? [source] : [];
  });
}

let ghostSavedCredentialManagerSingleton: GhostSavedCredentialManager | null = null;
function getGhostSavedCredentialManager(): GhostSavedCredentialManager {
  return ghostSavedCredentialManagerSingleton ??= new GhostSavedCredentialManager({
    vault: { read: readGhostSecret, readStrict: readGhostSecretStrict, store: storeGhostSecret, remove: removeGhostSecret },
    connections: getGhostConnectionManager(), connectionSources: ghostReusableConnectionSources, connectionSource: ghostReusableConnectionSource,
    captureTarget: ghostInstallMutationTargetFor,
    withMutationLock: withActiveOwnerGhostOauthMutationLock,
  });
}

function getGhostOauthAccountManager(): GhostOauthAccountManager {
  if (!ghostOauthManagerSingleton) {
    ghostOauthManagerSingleton = new GhostOauthAccountManager({
      connectionSources: ghostReusableConnectionSources,
      connectionSource: ghostReusableConnectionSource,
      vault: {
        read: (ghostId, storageKey) => readGhostSecret(ghostId, storageKey),
        readStrict: (ghostId, storageKey) => readGhostSecretStrict(ghostId, storageKey),
        readForUninstall: (ghostId, storageKey) => readGhostOauthManifestForUninstall(ghostId, storageKey),
        store: (ghostId, storageKey, value) => storeGhostSecret(ghostId, storageKey, value),
        remove: (ghostId, storageKey) => removeGhostSecret(ghostId, storageKey),
      },
      fetchImpl: (url, init) => outboundFetch(url, init as RequestInit),
      openExternal: (url) => shell.openExternal(url),
      presentDeviceUserCode: (prompt) => copyPrivateDeviceCode(clipboard, prompt.userCode),
      broker: createGhostOauthBrokerClient({
        apiPost: (path, body) => {
          requireAppCapability(
            'canUseCindyOAuthBroker',
            'Cindy OAuth broker requires a Cindy account.',
          );
          return serverApiFetch(path, {
            method: 'POST',
            body,
            baseUrl: () => getClientEndpoint('oauthBrokerApiBaseUrl'),
          });
        },
        hasLoginToken: () => getAccessToken() !== null,
        logger: log,
      }),
      resolveBrokerPublicUrl: (path) => {
        const base = getClientEndpoint('oauthBrokerApiBaseUrl');
        return `${base.replace(/\/+$/, '')}${path}`;
      },
      logger: log,
      reclaimPort: (port, instanceId, isCurrent) => {
        const owner = activeOwnerScopeKey();
        const current = () => isCurrent() && activeOwnerScopeKey() === owner;
        return reclaimLoopbackPort(port, log, async owners => {
          const parent = getDeepLinkMainWindow();
          const ghost = findGhostForInstanceId(instanceId);
          if (!current() || !parent || parent.isDestroyed() || !isTrustedAppRendererWindow(parent) || !ghost) return false;
          const confirmed = await confirmInWindow(parent, {
            title: t('settings.ghosts.detail.portReclaimTitle'),
            message: t('settings.ghosts.detail.portReclaimMessage')
              .replaceAll('{{name}}', () => ghost.manifest.name).replaceAll('{{port}}', () => String(port)),
            detail: owners.map(process => `${process.name} (PID ${process.pid})`).join('\n') + '\n\n' + t('settings.ghosts.detail.portReclaimDetail'),
            confirmText: t('commonUi.confirmDialog.confirm'),
            cancelText: t('commonUi.confirmDialog.cancel'),
            confirmVariant: 'destructive',
            bringToFront: true,
          });
          return confirmed && current();
        }, current);
      },
      onAccountConnected: ({ ghostId, label }) => {
        getGhostSetupChangeBus().emit(ghostId, { source: 'oauth' });
        broadcastGhostsChanged(getGhostManager().list(), false, { projectionOnly: true });
        broadcastGhostHostNotice(
          ghostId,
          label
            ? { textKey: 'oauthConnected', textArgs: { label } }
            : { textKey: 'oauthConnectedNoLabel' },
        );
      },
      onAccountStatusChanged: ({ ghostId, secretKey }) => {
        getGhostSetupChangeBus().emit(ghostId, {
          source: 'oauth',
          ref: secretKey,
        });
        broadcastGhostsChanged(getGhostManager().list(), false, { projectionOnly: true });
      },
      captureConnectTarget: ghostInstallMutationTargetFor,
      isConnectTargetCurrent: (ghostId, secretKey, decl, expectedConnectTarget) => {
        if (isAppSessionBoundaryPending()) return false;
        const manager = getGhostManager();
        const fastTarget = typeof manager.readInstalledInstanceTarget === 'function'
          ? manager.readInstalledInstanceTarget(ghostId)
          : undefined;
        const ghost = fastTarget
          ? (isGhostAvailableForActiveSession(installedGhostStoragePart(fastTarget)) ? fastTarget : null)
          : findGhostForInstanceId(ghostId);
        if (expectedConnectTarget !== undefined &&
            (!ghost || installedGhostMutationTargetToken(ghost, activeOwnerScopeKey()) !== expectedConnectTarget)) return false;
        const currentDecl = ghost
          ? ghost.manifest.network?.secrets?.find(
              (secret) => secret.key === secretKey && secret.source === 'oauth',
            )?.oauth
          : undefined;
        return currentDecl !== undefined && isDeepStrictEqual(currentDecl, decl);
      },
      withMutationLock: withActiveOwnerGhostOauthMutationLock,
      isTokenBrokerAuthorized: (ghostId, brokerSlug) =>
        isGhostTokenBrokerAuthorized(ghostId, 'runtime', undefined, brokerSlug),
      fetchAvatarHop: (url, init) => guardedOutboundFetch(url, { ...init, credentials: 'omit' }, () => {}),
    });
  }
  return ghostOauthManagerSingleton;
}

export function ghostInstallMutationTargetFor(ghostId: string): string | null {
  if (isAppSessionBoundaryPending()) return null;
  const manager = getGhostManager();
  const target = typeof manager.readInstalledInstanceTarget === 'function'
    ? manager.readInstalledInstanceTarget(ghostId)
    : undefined;
  if (target) {
    return isGhostAvailableForActiveSession(installedGhostStoragePart(target))
      ? installedGhostMutationTargetToken(target, activeOwnerScopeKey())
      : null;
  }
  const ghost = findGhostForInstanceId(ghostId);
  return ghost ? installedGhostMutationTargetToken(ghost, activeOwnerScopeKey()) : null;
}

let ghostConnectionManagerSingleton: GhostConnectionManager | null = null;
function getGhostConnectionManager(): GhostConnectionManager {
  if (!ghostConnectionManagerSingleton) {
    ghostConnectionManagerSingleton = new GhostConnectionManager({
      vault: {
        read: (ghostId, storageKey) => readGhostSecret(ghostId, storageKey),
        store: (ghostId, storageKey, value) => storeGhostSecret(ghostId, storageKey, value),
        remove: (ghostId, storageKey) => removeGhostSecret(ghostId, storageKey),
        readTail: (ghostId, storageKey) => readGhostSecretTail(ghostId, storageKey),
      },
    });
  }
  return ghostConnectionManagerSingleton;
}

export function readGitlabPluginToken(host: string): string | null {
  if (isGhostBoundaryPending()) return null;
  const manager = getGhostManager();
  const identity = createPluginLogicalIdentity(null, CINDY_GITLAB_GHOST_ID);
  const storage = pluginInstallStoragePart(pluginNewInstallRelId(identity));
  const known = [manager.findInstalledInstance(storage), manager.findInstalledInstance(CINDY_GITLAB_GHOST_ID)]
    .filter((ghost): ghost is InstalledGhost => !!ghost);
  const plugin = findInstalledGhostByIdentity(known, identity) ?? findInstalledGhostByIdentity(manager.list(), identity);
  if (!plugin || !plugin.enabled || plugin.approval.state !== 'approved') return null;
  const instance = installedGhostStoragePart(plugin);
  if (!isGhostAvailableForActiveSession(instance)) return null;
  return getGhostConnectionManager().resolveTokenByHost(instance, CINDY_GITLAB_CONNECTION_KEY, host);
}

let ghostSetupKvStore: GhostKvStore | null = null;

function getGhostOauthReauthSuggest(
  runtimeManifest: GhostManifest,
  storeId: string,
): GhostSetupReauthSuggest | undefined {
  return pluginOauthReauthSuggestion(getGhostOauthAccountManager(), storeId, runtimeManifest);
}

function getGhostSetupProbes(storeId: string, runtimeManifest: GhostManifest): GhostSetupProbes {
  if (!ghostSetupKvStore) throw new Error('ghost setup unavailable: ' + storeId);
  return pluginSetupProbes({
    secretSaved: ghostSecretSaved,
    oauth: getGhostOauthAccountManager(),
    connections: getGhostConnectionManager(),
    kv: ghostSetupKvStore,
  }, storeId, runtimeManifest);
}

function ghostUserSecretKeys(manifest: GhostManifest): string[] {
  const network = (manifest.network?.secrets ?? [])
    .filter((secret) => (!secret.source || secret.source === 'user') && !secret.oauth)
    .map((secret) => secret.key);
  const node = (manifest.node?.secretBindings ?? [])
    .filter((binding) => !binding.oauthSecret)
    .map((binding) => binding.key);
  return [...new Set([...network, ...node])];
}

export function hasGhostUserSecretsForSetup(instanceKey: string): boolean {
  const ghost = findGhostForInstanceId(instanceKey);
  if (!ghost) return false;
  const storeId = installedGhostStoragePart(ghost);
  return ghostUserSecretKeys(ghost.manifest).some((key) => ghostSecretSaved(storeId, key));
}

export function hasAllGhostUserSecretsForSetup(instanceKey: string): boolean {
  const ghost = findGhostForInstanceId(instanceKey);
  if (!ghost) return false;
  const keys = ghostUserSecretKeys(ghost.manifest);
  if (keys.length === 0) return false;
  const storeId = installedGhostStoragePart(ghost);
  return keys.every((key) => ghostSecretSaved(storeId, key));
}

export function readGhostUserSecretsForSetup(instanceKey: string): Record<string, string> {
  const ghost = findGhostForInstanceId(instanceKey);
  if (!ghost) return {};
  const storeId = installedGhostStoragePart(ghost);
  const out: Record<string, string> = {};
  for (const key of ghostUserSecretKeys(ghost.manifest)) {
    const value = readGhostSecretStrict(storeId, key);
    if (value) out[key] = value;
  }
  return out;
}

export function storeGhostUserSecretsForSetup(instanceKey: string, values: Record<string, string>): number {
  const ghost = findGhostForInstanceId(instanceKey);
  if (!ghost) return 0;
  const storeId = installedGhostStoragePart(ghost);
  const declared = new Set(ghostUserSecretKeys(ghost.manifest));
  let written = 0;
  for (const [key, value] of Object.entries(values)) {
    if (!declared.has(key) || ghostSecretSaved(storeId, key)) continue;
    if (!storeGhostSecret(storeId, key, value)) continue;
    getGhostSetupChangeBus().emit(storeId, { source: 'secret', ref: key });
    written += 1;
  }
  return written;
}

export function getGhostSetupAssessment(ghostId: string): GhostSetupAssessment {
  const ghost = findGhostForInstanceId(ghostId);
  if (!ghost || !ghostSetupKvStore) {
    throw new Error('ghost setup unavailable: ' + ghostId);
  }
  const storeId = installedGhostStoragePart(ghost);
  const runtimeManifest = ghost.manifest;
  return assessPluginSetup({
    manifest: runtimeManifest,
    probes: getGhostSetupProbes(storeId, runtimeManifest),
    revision: getGhostSetupChangeBus().currentRevision(storeId),
    reauthSuggestion: () => getGhostOauthReauthSuggest(runtimeManifest, storeId),
  });
}

export async function executeGhostSetupAction(args: {
  sessionId: string;
  ghostId: string;
  action: GhostSetupAllowedAction;
  responseTarget?: GhostSetupInteractionResponseTarget;
  onAuthorizationUrl?: (url: string) => void;
  assertCurrent?: () => void;
  beforeCommit?: () => Promise<void>;
}): Promise<GhostSetupActionResult> {
  const ghost = findGhostForInstanceId(args.ghostId);
  if (!ghost) {
    return {
      ok: false,
      errorCode: 'TARGET_UNAVAILABLE',
      message: t('newChat.pluginSetup.pluginUnavailable'),
    };
  }
  const storeId = installedGhostStoragePart(ghost);
  if (args.action.kind === 'oauth_connect') {
    const secretKey = parseOauthConnectSecretKey(args.action.id);
    if (!secretKey) {
      return { ok: false, errorCode: 'ACTION_STALE', message: '授权动作已失效' };
    }
    const runtimeManifest = ghost.manifest;
    const decl = runtimeManifest.network?.secrets?.find(
      (secret) => secret.key === secretKey && secret.source === 'oauth',
    )?.oauth;
    if (!decl) {
      return {
        ok: false,
        errorCode: 'ACTION_STALE',
        message: '授权声明已变更，请重新尝试',
      };
    }
    if (
      decl.tokenBroker !== undefined &&
      !isGhostTokenBrokerAuthorized(storeId, 'runtime', undefined, decl.tokenBroker)
    ) {
      return {
        ok: false,
        errorCode: 'AUTH_FAILED',
        message: '当前安装来源或组织身份无权使用授权 broker',
      };
    }
    const remote = getRemoteOauthContext();
    try {
      remote?.assertCurrent();
      const connected = await getGhostOauthAccountManager().connectAccount(
        storeId,
        secretKey,
        decl,
        {
          deliveryHosts: runtimeManifest.network?.hosts,
          remote,
          onAuthorizationUrl: remote ? undefined : args.onAuthorizationUrl,
          assertCurrent: args.assertCurrent,
          beforeCommit: args.beforeCommit,
        },
      );
      remote?.finish(connected.ok);
      return connected.ok
        ? { ok: true }
        : {
            ok: false,
            errorCode: mapGhostOauthConnectError(connected.error),
            message: connected.detail ?? connected.error,
          };
    } catch (error) {
      remote?.finish(false);
      if (remote)
        return { ok: false, errorCode: 'AUTH_FAILED', message: 'Remote authorization unavailable' };
      throw error;
    }
  }

  const navigation = ghostSetupNavigationForAction(storeId, args.action);
  if (!navigation) {
    return { ok: false, errorCode: 'ACTION_STALE', message: '不支持的插件设置动作' };
  }
  if (!args.responseTarget || args.responseTarget.isDestroyed()) {
    return {
      ok: false,
      errorCode: 'WINDOW_CLOSED',
      message: '发起设置的窗口已关闭，请重新尝试',
    };
  }
  args.responseTarget.send(MAKER_PUSH.PLUGIN_SETUP_NAVIGATE, {
    sessionId: args.sessionId,
    ...navigation,
  });
  return { ok: true, waitingExternal: true };
}

export async function executeGhostSetupInlineAction(
  args: GhostSetupInlineActionInput,
): Promise<GhostSetupActionResult> {
  return executeGhostSetupInlineSubmission(
    {
      getAssessment: getGhostSetupAssessment,
      getManifest: (ghostId) => {
        const ghost = findGhostForInstanceId(ghostId);
        return ghost ? ghost.manifest : null;
      },
      storeSecret: (ghostId, secretKey, value) => {
        const ghost = findGhostForInstanceId(ghostId);
        return storeGhostSecret(
          ghost ? installedGhostStoragePart(ghost) : ghostId,
          secretKey,
          value,
        );
      },
      emitChange: (ghostId, secretKey) => {
        const ghost = findGhostForInstanceId(ghostId);
        getGhostSetupChangeBus().emit(ghost ? installedGhostStoragePart(ghost) : ghostId, {
          source: 'secret',
          ref: secretKey,
        });
      },
      onSaved: (ghostId, label) => {
        broadcastGhostHostNotice(ghostId, {
          textKey: 'secretSaved',
          textArgs: { name: label },
        });
      },
      logger: log,
    },
    args,
  );
}

export function bindGhostSetupConnectionAction(args: { ghostId: string; actionId: string; onCommitted(): void }):
  ((value: import('@cindy/device-link').PluginConnectionInput) => boolean) | null {
  const ghost = findGhostForInstanceId(args.ghostId);
  const manifest = ghost?.manifest;
  if (!manifest || !ghost) return null;
  const expectedManifest = JSON.stringify(manifest);
  const storagePart = installedGhostStoragePart(ghost);
  const expectedTarget = ghostInstallMutationTargetFor(storagePart);
  return value => {
    if (expectedTarget === null || ghostInstallMutationTargetFor(storagePart) !== expectedTarget) return false;
    return executeGhostSetupConnectionSubmission({
      getAssessment: getGhostSetupAssessment,
      getManifest: ghostId => findGhostForInstanceId(ghostId)?.manifest ?? null,
      manager: getGhostConnectionManager(),
      emitChange: (ghostId, key) => {
        const instance = findGhostForInstanceId(ghostId);
        getGhostSetupChangeBus().emit(
          instance ? installedGhostStoragePart(instance) : ghostId,
          { source: 'connection', ref: key },
        );
      },
    }, { ...args, ghostId: storagePart, value, expectedManifest });
  };
}

function captureGhostNetworkRequestGuard(ghostId: string): () => void {
  const ownerScopeKey = activeOwnerScopeKey();
  const expectedTarget = ghostInstallMutationTargetFor(ghostId);
  return () => {
    requireCurrentPluginInteraction();
    if (isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey ||
        expectedTarget === null || ghostInstallMutationTargetFor(ghostId) !== expectedTarget) {
      throw new Error('插件安装或账号已变化，本次网络结果已丢弃');
    }
  };
}

const bundledMcpAppsManual = createMcpAppsManualResolver({
  appVersion: () => app.getVersion(),
  readManual: () => {
    try {
      return fs.readFileSync(path.join(resolveBundledSystemSkillsRoot({
        isPackaged: app.isPackaged,
        appPath: app.getAppPath(),
        resourcesPath: process.resourcesPath,
      }), PLUGIN_PAGE_MANUAL_SKILL_PATH));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  cdnBaseUrl: () => getClientEndpoint('cdnBaseUrl'),
});

export function getGhostNetworkSlot(): GhostNetworkSlot {
  if (!networkSlotSingleton) {
    networkSlotSingleton = new GhostNetworkSlot({
      captureRequestGuard: captureGhostNetworkRequestGuard,
      onDeferredNetworkAccess: ghost => {
        if (typeof ghost.namespace !== 'string' || ghost.namespace === 'local') return;
        const record = getPluginMarketLedger().installationForAuthorization({ ghostId: ghost.manifest.id, namespace: ghost.namespace });
        const directory = readByokPluginDirectory();
        if (!record?.installed || !record.byokManaged || record.sha256 !== ghost.installedPackageSha256 ||
          !directory.live || !directory.authoritative || directory.organizationId !== record.organizationId) return;
        setByokPluginInstallState(directory.providers.filter(provider => !provider.invalidPluginEngine &&
          provider.pluginEngine?.ghostId === record.ghostId && matchesByokBindingId(record, provider.pluginEngine.pluginId)),
        'confirmation-required');
      },
      getCallSignal: (id, callId) => getGhostPipeDispatcher().getPendingCallSignal(id, callId) ?? undefined,
      isSharedGuestCall: (id, callId) =>
        isPluginHostToolSharedGuestCaller(id, callId, getPendingGhostCallLookup(), isSharedGuestTurnActive),
      resolveWebSocketAgent: createOutboundHttpAgent,
      createTransferProgress: createGhostFileTransferProgress,
      saveLibraryStream: (id, input) => getGhostLibrarySlot().importStream(id, input),
      uploadFileSize: async (id, value, library) => {
        if (!library) {
          if (!(await ledger.ghostCanRead(value, id))) return undefined;
          return (await ledger.getBlobInfo(value))?.bytes;
        }
        return (await createPluginFileAccess({
          libraryPath: (instance, file) => getGhostLibrarySlot().resolvePanelFilePath(instance, file),
          libraryMime: mediaTypeForLibraryPath,
        }).describe(id, `library:${value}`))?.size;
      },
      readLibraryFile: (id, relativePath, signal, rangeHeader) => createPluginFileAccess({
        libraryPath: (instance, file) => getGhostLibrarySlot().resolvePanelFilePath(instance, file),
        libraryMime: mediaTypeForLibraryPath,
      }).read(id, `library:${relativePath}`, new Request('https://cindy.invalid/', {
        signal,
        ...(rangeHeader ? { headers: { Range: rangeHeader } } : {}),
      })),
      readHandoffFile: async (id, ref, signal) => {
        signal.throwIfAborted();
        return getGhostHandoffStore().read(id, ref);
      },
      readHandoffFileRange: async (id, ref, offset, length, maxBytes, signal) => {
        signal.throwIfAborted();
        return getGhostHandoffStore().readRange(id, ref, offset, length, maxBytes);
      },
      touchHandoffFiles: (id, refs) => getGhostHandoffStore().touch(id, refs),
      getGhost: (id) => {
        const ghost = findGhostForInstanceId(id);
        return ghost;
      },
      inFlightCallInfo: (callId) => getGhostCardService().inFlightCallInfoOf(callId),
      mcpAppsManual: bundledMcpAppsManual,
      readSecret: (ghostId, secretKey) => readGhostSecret(ghostId, secretKey),
      resolveSavedCredential: (ghostId, secretKey) => getGhostSavedCredentialManager().resolve(ghostId, secretKey),
      readGhCliToken: () => getSharedGhCliTokenSource().readToken(),
      invalidateGhCliToken: () => getSharedGhCliTokenSource().invalidate(),
      readGithubAppToken,
      getLoginEmail: () => getAuthState().user?.email ?? null,
      fetchImpl: (url, init) => outboundFetch(url, init as RequestInit),
      fetchPublicImpl: (url, init, beforeDispatch) =>
        guardedOutboundFetch(url, init as RequestInit, beforeDispatch),
      isSupportedMediaMime: (mime) => supportedMime(mime),
      saveGhostMedia: async ({ ghostId, buffer, mimeType, label, callId, assertStillValid }) => {
        const ownerScopeKey = activeOwnerScopeKey();
        const assertOwnerScopeCurrent = (): void => {
          assertStillValid?.();
          if (isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) {
            throw new Error('媒体任务期间账号已切换,本次结果已丢弃');
          }
        };
        assertOwnerScopeCurrent();
        const db = getDbClient().drizzle;
        const r = await ingestMedia(
          {
            buffer,
            mimeType,
            isCache: false,
            refs: [
              {
                refKind: 'ghost-gallery',
                refId: ghostId,
                originKind: 'ghost',
                originId: ghostId,
                ...(label ? { label } : {}),
              },
            ],
            assertStillValid: assertOwnerScopeCurrent,
            refCompensationScope: captureMediaRefCompensationScope(ownerScopeKey),
          },
          db,
        );
        recordGhostCallMedia(ghostId, callId, r.url);
        return { url: r.url, hash: r.hash, ext: r.ext };
      },
      readGhostMedia: async (ghostId, hash) => {
        if (!(await ledger.ghostCanRead(hash, ghostId))) return null;
        const info = await ledger.getBlobInfo(hash);
        if (!info) return null;
        try {
          const { buffer } = await blobStore.readFile(blobStore.blobUrl(hash, info.ext));
          return { buffer, mimeType: info.mimeType, ext: info.ext };
        } catch {
          return null;
        }
      },
      readGhostMediaRange: async (ghostId, hash, offset, length, maxBytes, signal) => {
        signal.throwIfAborted();
        if (!(await ledger.ghostCanRead(hash, ghostId))) return null;
        const info = await ledger.getBlobInfo(hash);
        if (!info) return null;
        signal.throwIfAborted();
        let opened: Awaited<ReturnType<typeof blobStore.openBlobFile>>;
        try {
          opened = await blobStore.openBlobFile(blobStore.blobUrl(hash, info.ext));
        } catch {
          return null;
        }
        try {
          const result = await readBoundedHandleRange(opened.file, opened.totalSize, offset, length, maxBytes);
          if (typeof result === 'string') return result;
          return { bytes: result.bytes, totalSize: result.totalSize, mimeType: info.mimeType || opened.mimeType };
        } finally {
          await opened.file.close();
        }
      },
      takeDirDeposit: (ghostId, token, callId) => getDirDepositVault().take(ghostId, token, callId),
      writeSaveDeposit: (ghostId, token, fileName, bytes) =>
        getSaveDepositVault().write(ghostId, token, fileName, bytes),
      oauthTokens: {
        getFreshAccessToken: (ghostId, secretKey, decl, accountId) =>
          getGhostOauthAccountManager().getFreshAccessToken(ghostId, secretKey, decl, accountId),
        invalidateAccessToken: (ghostId, secretKey, accountId) =>
          getGhostOauthAccountManager().invalidateAccessToken(ghostId, secretKey, accountId),
      },
      connectionTokens: {
        resolve: resolveConnectionAudienceForGhost,
        explain: explainConnectionAudienceForGhost,
        getToken: (input) => getConnectionTokenProvider().getToken(input),
        invalidate: (input) => getConnectionTokenProvider().invalidate(input),
      },
      connections: {
        hostsFor: async (ghostId) => {
          const ghost = findGhostForInstanceId(ghostId);
          const decls = ghost?.manifest.network?.connections ?? [];
          const mgr = getGhostConnectionManager();
          const hosts: string[] = [];
          for (const decl of decls) {
            for (const host of mgr.hostsOf(ghostId, decl.key)) {
              if (!hosts.includes(host)) hosts.push(host);
            }
          }
          if (ghost && canUseGitlabHostCredentials(ghost) && decls.some((decl) => decl.source === 'glab-cli')) {
            for (const host of await glabCliTokenSource.listLoggedInHosts()) {
              const normalized = normalizeGhostConnectionHost(host);
              if (normalized && !hosts.includes(normalized)) hosts.push(normalized);
            }
          }
          return hosts;
        },
        tokenFor: (ghostId, hostname) => {
          const ghost = findGhostForInstanceId(ghostId);
          const decls = ghost?.manifest.network?.connections ?? [];
          const mgr = getGhostConnectionManager();
          for (const decl of decls) {
            const token = mgr.resolveTokenByHost(ghostId, decl.key, hostname);
            if (token !== null) {
              return { value: token, header: decl.inject.header, format: decl.inject.format };
            }
          }
          const normalized = normalizeGhostConnectionHost(hostname);
          if (
            normalized &&
            ghost &&
            canUseGitlabHostCredentials(ghost) &&
            decls.some((decl) => decl.source === 'glab-cli')
          ) {
            return glabCliTokenSource.readTokenDetailed(normalized).then((glab) =>
              glab.ok
                ? { value: glab.token, header: 'Authorization', format: 'Bearer {value}', hostManaged: true }
                : null,
            );
          }
          return null;
        },
      },
      log,
    });
  }
  return networkSlotSingleton;
}

let fsSlotSingleton: GhostFsSlot | null = null;
let storageServiceSingleton: HostStorageService | null = null;

export function getGhostStorageService(): HostStorageService {
  storageServiceSingleton ??= new HostStorageService({
    ownerKey: () => JSON.stringify(getActiveDataOwnerPushStamp()), getGhost: findGhostForInstanceId,
    listGhosts: () => getGhostManager().list(),
    handoff: getGhostHandoffStore(),
    providers: createHostStorageProviders({
      kv: {
        readStrict: id => { if (!ghostSetupKvStore) throw new Error('HOST_NOT_READY'); return ghostSetupKvStore.readStrict(id); },
        write: (id, value) => { if (!ghostSetupKvStore) throw new Error('HOST_NOT_READY'); ghostSetupKvStore.write(id, value); },
      }, kvChanged: id => getGhostSetupChangeBus().emit(id, { source: 'kv' }),
      files: getGhostFsSlot(), library: getGhostLibrarySlot(), handoff: getGhostHandoffStore(),
      media: createPluginFileAccess({ libraryPath: (id, relative) => getGhostLibrarySlot().resolvePanelFilePath(id, relative),
        libraryMime: mediaTypeForLibraryPath, openHandoff: (id, ref) => getGhostHandoffStore().openForPage(id, ref) }),
    }),
  });
  return storageServiceSingleton;
}

export function getGhostFsSlot(): GhostFsSlot {
  if (!fsSlotSingleton) {
    fsSlotSingleton = new GhostFsSlot({
      beginOperation: id => pluginRetirement.begin(id),
      getGhost: findGhostForInstanceId,
      dataRootDir: () => ownerScopedUserDataPath('ghost-fs'),
      ownerKey: () => JSON.stringify(getActiveDataOwnerPushStamp()),
      resolvePickedDirectory: getGhostPickedDirectory,
      getCallSignal: (id, callId) => getGhostPipeDispatcher().getPendingCallSignal(id, callId),
      isSharedGuestCall: (id, callId) =>
        isPluginHostToolSharedGuestCaller(id, callId, getPendingGhostCallLookup(), isSharedGuestTurnActive),
      watchDirectory: async (root, changed, failed) => {
        const { watcherHostClient } = await import('../watcher-host/index.js');
        if (watcherHostClient.isDegraded) throw new Error('FILE_WATCH_UNAVAILABLE');
        const subscription = await watcherHostClient.subscribe(root, [...GHOST_FS_WATCH_IGNORE_PATTERNS], events => {
          for (const event of events) {
            const relative = path.relative(root, event.path).split(path.sep).join('/');
            changed({ type: event.type, path: relative });
          }
        }, failed);
        if (watcherHostClient.isDegraded) { await subscription.unsubscribe(); throw new Error('FILE_WATCH_UNAVAILABLE'); }
        return () => subscription.unsubscribe();
      },
      callInfo: (callId) => getGhostCardService().callInfoOf(callId),
      inFlightCallInfo: (callId) => getGhostCardService().inFlightCallInfoOf(callId),
      getSessionSnapshot: async () => null,
      requestWriteConfirm: async (sessionId, payload) => {
        const bridge = getGhostGrantConfirmBridge();
        if (!bridge) return { confirmed: false, reason: 'session_closed' };
        return bridge.request(sessionId, payload);
      },
      writeSaveDeposit: (ghostId, token, fileName, bytes) =>
        getSaveDepositVault().write(ghostId, token, fileName, bytes),
      log,
    });
  }
  return fsSlotSingleton;
}

let librarySlotSingleton: GhostLibrarySlot | null = null;

export function getGhostLibrarySlot(): GhostLibrarySlot {
  if (!librarySlotSingleton) {
    const bindingStore = new LibraryBindingStore({
      assertCurrent: requireCurrentPluginInteraction,
      getFile: () => ownerScopedUserDataPath('libraries-binding.json'),
      getManagedRoots: () => [app.getPath('userData')],
      getDefaultRoot: (ghostId) => ownerScopedUserDataPath('libraries', ghostId),
      log,
    });
    librarySlotSingleton = new GhostLibrarySlot({
      getGhost: findGhostForInstanceId,
      prepareRequest: finishPendingLegacyLibraryReattach,
      bindingStore,
      getDefaultRoot: (ghostId) => ownerScopedUserDataPath('libraries', ghostId),
      getStagingRoot: (ghostId) => ownerScopedUserDataPath('library-staging', ghostId),
      createStagingStore: (deps) => new LibraryStagingStore(deps),
      captureMutationOwner: () => captureGhostMutationOwner(),
      beginMutation: (expected) => beginGhostMutation(expected as ActiveAppSession | undefined),
      captureOwnerScope: () => isCurrentPluginInteraction() ? activeOwnerScopeKey() : null,
      createVault: (deps) => new LibraryVault(deps),
      createSqlService: (deps) => new LibrarySqlService(deps),
      getDiskFreeBytes: (root) => statfsFreeBytes(root),
      workerScriptPath: defaultLibraryDbWorkerPath,
      betterSqliteModulePath: () => resolveBetterSqliteModuleEntry() ?? 'better-sqlite3',
      betterSqliteNativeBinding: resolveBetterSqliteNativeBinding,
      log,
      syncAgentReadonlyExtraDir: syncMivoLibraryExtraDirFromSlot,
      showItemInFolder: (absPath) => {
        shell.showItemInFolder(absPath);
      },
      showSaveDialog: async (opts) => {
        const candidates = mainShellWindows().filter(
          (window) => window.isVisible() && !window.isMinimized(),
        );
        const focused = BrowserWindow.getFocusedWindow();
        const win =
          focused && !focused.isDestroyed() && candidates.includes(focused)
            ? focused
            : candidates[0];
        if (!win) throw new Error('没有可挂靠的宿主窗口');
        const title = t('settings.ghosts.saveAs.dialogTitle').replaceAll(
          '{{name}}',
          opts.ghostName,
        );
        const message = t('settings.ghosts.saveAs.dialogMessage').replaceAll(
          '{{name}}',
          opts.ghostName,
        );
        const picked = await dialog.showSaveDialog(win, {
          title,
          message,
          defaultPath: opts.defaultPath,
        });
        return { canceled: picked.canceled, filePath: picked.filePath };
      },
      writeClipboardPng: async (pngBytes) => {
        const candidates = mainShellWindows().filter(
          (window) => window.isVisible() && !window.isMinimized(),
        );
        if (candidates.length === 0) {
          throw new Error('没有可挂靠的宿主窗口');
        }
        const image = nativeImage.createFromBuffer(pngBytes);
        if (image.isEmpty()) {
          throw new Error('无法把 PNG 字节写成剪贴板位图');
        }
        clipboard.writeImage(image);
      },
    });
    setGhostLibraryFileResolver((ghostId, relPath) =>
      librarySlotSingleton
        ? librarySlotSingleton.resolvePanelFilePath(ghostId, relPath)
        : Promise.resolve(null),
    );
  }
  return librarySlotSingleton;
}

async function relocateGhostLibraryTo(id: string, candidate: string, assertReceipt?: () => void) {
  return withGhostLibraryMutation(id, () => relocateGhostLibraryToLocked(id, candidate),
    result => result.ok ? assertReceipt : undefined);
}

async function withGhostLibraryMutation<T>(id: string, operation: () => Promise<T>,
  completionGuard?: (result: T) => (() => void) | undefined,
): Promise<T> {
  const expectedTarget = ghostLibraryDeleteTargetFor(id);
  const manager = getGhostManager();
  return withCapturedLibraryLock(() => {
    requireCurrentPluginInteraction();
    if (expectedTarget === null || ghostLibraryDeleteTargetFor(id) !== expectedTarget) {
      throwIpcError('PRECONDITION_FAILED', 'Library 对应的 Plugin 或账号已变化，请重试');
    }
  }, run => manager.runExclusiveMutation(run), async () => {
    const releaseMutation = beginGhostMutation();
    try {
      return await operation();
    } finally {
      releaseMutation();
    }
  }, completionGuard);
}

async function relocateGhostLibraryToLocked(
  id: string,
  candidate: string,
  opts?: { allowInsideManagedRoot?: boolean },
): Promise<{ ok: boolean; message?: string }> {
  const storagePart = libraryStorageKeyFor(id);
  if (!storagePart) return { ok: false, message: '非法插件 id' };
  id = storagePart;
  const slot = getGhostLibrarySlot();
  const finishRelocation = (result: { ok: boolean; message?: string }) => finishLibraryRelocation(result,
    () => slot.disposeGhost(id), () => refreshMivoLibraryExtraDirGrant(),
    error => log.warn('library relocation cleanup failed', { ghostId: id, error: error instanceof Error ? error.message : String(error) }));
  slot.setRelocating(id, true);
  try {
    await slot.disposeGhost(id);
    const resolution = await getGhostLibraryBindingStore().resolveLibraryRoot(id);
    const fromRoot =
      resolution.kind === 'custom' && resolution.root !== null
        ? resolution.root
        : ownerScopedUserDataPath('libraries', id);
    let fromExists = true;
    try {
      await fs.promises.stat(fromRoot);
    } catch {
      fromExists = false;
    }
    if (!fromExists) {
      const set = await getGhostLibraryBindingStore().setBinding(
        id,
        candidate,
        (root) => statfsFreeBytes(root),
        {
          allowInsideManagedRoot: opts?.allowInsideManagedRoot,
        },
      );
      return await finishRelocation(set);
    }
    try {
      await assertLibraryMetaOwner(fromRoot, id);
    } catch {
      return { ok: false, message: 'Library 归属无法确认，请先恢复原位置' };
    }
    const result = await migrateGhostLibrary({
      ghostId: id,
      fromRoot,
      candidate,
      deps: {
        assertCurrent: requireCurrentPluginInteraction,
        getFile: () => ownerScopedUserDataPath('libraries-binding.json'),
        getManagedRoots: () => [app.getPath('userData')],
        getDefaultRoot: (gid) => ownerScopedUserDataPath('libraries', gid),
        getDiskFreeBytes: (root) => statfsFreeBytes(root),
        copySqlite: async (from, to) => {
          const db = createBetterSqliteDatabase(from, { readonly: true });
          try {
            await db.backup(to);
          } finally {
            db.close();
          }
        },
        checkSqliteHealthy: async (abs) => {
          const db = createBetterSqliteDatabase(abs, { readonly: true });
          try {
            const row = db.prepare('PRAGMA quick_check').get() as
              { quick_check?: string } | undefined;
            return row?.quick_check === 'ok';
          } finally {
            db.close();
          }
        },
        log,
      },
      applyBinding: async (c) => {
        const set = await getGhostLibraryBindingStore().setBinding(id, c, undefined, {
          allowInsideManagedRoot: opts?.allowInsideManagedRoot,
        });
        return set.ok ? { ok: true } : { ok: false, message: set.message };
      },
      allowInsideManagedRoot: opts?.allowInsideManagedRoot,
    });
    return await finishRelocation(result);
  } finally {
    slot.setRelocating(id, false);
  }
}

export async function getGhostLibraryOverview(ghostId: string): Promise<GhostLibraryOverview> {
  const ghost = findGhostForInstanceId(ghostId);
  const storagePart = libraryStorageKeyFor(ghostId);
  const supported = ghost?.manifest.library === true;
  if (!storagePart) {
    return {
      supported,
      state: 'unavailable',
      reason: '非法插件 id',
      location: 'default',
      customCandidate: null,
      usedBytes: 0,
      fileCount: 0,
      diskFreeBytes: null,
      softLimitBytes: DEFAULT_LIBRARY_LIMITS.softLimitBytes,
      softLimitExceeded: false,
      orphaned: false,
      legacyLibrary: null,
      legacyLibraryInUse: false,
    };
  }
  await finishPendingLegacyLibraryReattach()?.catch((error: unknown) => {
    log.warn('library reattach recovery failed', { error: error instanceof Error ? error.message : String(error) });
  });
  requireCurrentPluginInteraction();
  const store = getGhostLibraryBindingStore();
  const binding = await store.getBinding(storagePart);
  const resolution = await store.resolveLibraryRoot(storagePart);
  const root = resolution.kind === 'custom' && resolution.root !== null
    ? resolution.root
    : ownerScopedUserDataPath('libraries', storagePart);
  let usedBytes = 0;
  let fileCount = 0;
  let orphaned = false;
  let state: GhostLibraryOverview['state'] = 'ready';
  let reason: string | null = null;
  if (resolution.kind === 'custom' && resolution.root === null) {
    state = 'unavailable';
    reason = resolution.drift;
  } else {
    const liveOverview = await librarySlotSingleton?.readOverviewSnapshot(storagePart, root);
    if (liveOverview) {
      if (liveOverview.meta) {
        if (liveOverview.meta.ghostId !== storagePart) {
          state = 'unavailable';
          reason = 'corrupt';
        } else {
          orphaned = liveOverview.meta.orphaned !== undefined;
          usedBytes = liveOverview.usage?.usedBytes ?? 0;
          fileCount = liveOverview.usage?.fileCount ?? 0;
          state = liveOverview.state;
          reason = liveOverview.reason ?? (liveOverview.usage?.dirty ? 'usage-checkpoint-dirty' : null);
        }
      } else {
        state = 'unavailable';
        reason = liveOverview.reason ?? 'corrupt';
      }
    } else {
      const cold = await readLibraryOverviewCold(root, storagePart);
      state = cold.state;
      reason = cold.reason;
      orphaned = cold.orphaned;
      usedBytes = cold.usedBytes;
      fileCount = cold.fileCount;
    }
  }
  let diskFreeBytes: number | null = null;
  try {
    diskFreeBytes = await statfsFreeBytes(root);
  } catch {
    diskFreeBytes = null;
  }
  return {
    supported,
    state,
    reason,
    location: binding !== null ? 'custom' : 'default',
    customCandidate: binding?.root ?? null,
    usedBytes,
    fileCount,
    diskFreeBytes,
    softLimitBytes: DEFAULT_LIBRARY_LIMITS.softLimitBytes,
    softLimitExceeded: usedBytes > DEFAULT_LIBRARY_LIMITS.softLimitBytes,
    orphaned,
    ...(supported && ghost
      ? await findLegacyLibraryUsage(ghost)
      : { legacyLibrary: null, legacyLibraryInUse: false }),
  };
}

interface LegacyLibraryCandidate {
  kind: 'candidate';
  fromId: string;
  toId: string;
  oldLocation: 'default' | 'custom';
  provenance: 'uninstalled' | 'unknown';
  usedBytes: number;
  fileCount: number;
}

async function countLibraryFiles(root: string, limit = 20000): Promise<{ usedBytes: number; fileCount: number }> {
  let usedBytes = 0;
  let fileCount = 0;
  const stack = [root];
  while (stack.length > 0 && fileCount < limit) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        fileCount += 1;
        usedBytes += (await fs.promises.stat(full).catch(() => null))?.size ?? 0;
      }
    }
  }
  return { usedBytes, fileCount };
}

async function findLegacyLibraryCandidate(
  ghost: InstalledGhost,
): Promise<LegacyLibraryCandidate | { kind: 'in-use' } | null> {
  const fromId = ghost.manifest.id;
  const toId = installedGhostStoragePart(ghost);
  if (fromId === toId || ghost.manifest.library !== true || !isValidGhostId(fromId)) return null;
  const offer = getGhostManager().bareLibraryOffer(fromId, ghost.namespace ?? null);
  if (offer === 'unavailable') return null;
  const store = getGhostLibraryBindingStore();
  if (await store.getBinding(toId) !== null) return null;
  let oldLocation: 'default' | 'custom' = 'default';
  let root = ownerScopedUserDataPath('libraries', fromId);
  if (await store.getBinding(fromId) !== null) {
    const resolution = await store.resolveLibraryRoot(fromId);
    if (resolution.kind !== 'custom' || resolution.root === null) return null;
    oldLocation = 'custom';
    root = resolution.root;
  }
  const rootStat = await fs.promises.lstat(root).catch(() => null);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return null;
  if (offer === 'in-use') return { kind: 'in-use' };
  const hostDir = path.join(root, '.cindy-library');
  if (!(await fs.promises.lstat(hostDir).catch(() => null))) {
    const usage = await countLibraryFiles(root);
    if (usage.fileCount === 0) return null;
    return { kind: 'candidate', fromId, toId, oldLocation, provenance: 'unknown', ...usage };
  }
  let meta: { ghostId?: unknown };
  try {
    meta = JSON.parse(await fs.promises.readFile(path.join(hostDir, 'meta.json'), 'utf8')) as typeof meta;
  } catch {
    return null;
  }
  if (meta.ghostId !== fromId) return null;
  let usedBytes = 0;
  let fileCount = 0;
  try {
    const usage = await readLibraryUsageSnapshot(root);
    usedBytes = usage?.bytes ?? 0;
    fileCount = usage?.files ?? 0;
  } catch {
  }
  return { kind: 'candidate', fromId, toId, oldLocation, provenance: 'uninstalled', usedBytes, fileCount };
}

async function findLegacyLibraryUsage(
  ghost: InstalledGhost,
): Promise<Pick<GhostLibraryOverview, 'legacyLibrary' | 'legacyLibraryInUse'>> {
  try {
    const found = await findLegacyLibraryCandidate(ghost);
    if (found?.kind === 'in-use') return { legacyLibrary: null, legacyLibraryInUse: true };
    return {
      legacyLibrary: found
        ? { usedBytes: found.usedBytes, fileCount: found.fileCount, provenance: found.provenance }
        : null,
      legacyLibraryInUse: false,
    };
  } catch (error) {
    log.warn('legacy library lookup failed', { error: error instanceof Error ? error.message : String(error) });
    return { legacyLibrary: null, legacyLibraryInUse: false };
  }
}

function legacyLibraryReattachDeps(assertCurrent: () => void): LegacyLibraryReattachDeps {
  const ownerKey = activeOwnerScopeKey();
  const store = getGhostLibraryBindingStore();
  return {
    journalFile: () => ownerScopedUserDataPath('library-reattach.json'),
    defaultRoot: (id) => ownerScopedUserDataPath('libraries', id),
    stagingRoot: (id) => ownerScopedUserDataPath('library-staging', id),
    trashRoot: () => ownerScopedUserDataPath('libraries-trash'),
    relocateCustomBinding: (fromId, toId) => store.relocateBinding(fromId, toId),
    assertCustomBindingRelocatable: (fromId, toId) => store.assertCanRelocateBinding(fromId, toId),
    customRoot: async (id) => {
      const binding = await store.getBinding(id, { strict: true });
      return binding ? path.join(binding.root, id) : null;
    },
    relocateMeta: async (root, fromId, toId) => {
      assertCurrent();
      await relocateOrAdoptLibraryMeta(root, fromId, toId, async (dir, from, to) => {
        await relocateLibraryMetaOwner(dir, from, to, assertCurrent, { clearOrphaned: true });
      });
    },
    relocateStaging: (root, fromId, toId) =>
      relocateLibraryStagingOwner(root, fromId, toId, ownerKey, assertCurrent),
    assertCurrent,
  };
}

const libraryRestartRequired = new Set<string>();

function libraryRestartRequiredKey(id: string): string {
  return `${activeOwnerScopeKey()}\0${id}`;
}

function libraryRestartRequiredReason(id: string): string | null {
  return libraryRestartRequired.has(libraryRestartRequiredKey(id))
    ? t('settings.ghosts.library.legacyReattachNeedsRestart')
    : null;
}

async function closePartitionPages(partitionSession: Session, timeoutMs = 5_000): Promise<void> {
  const pages = electronWebContents.getAllWebContents()
    .filter((page) => !page.isDestroyed() && page.session === partitionSession);
  await Promise.all(pages.map((page) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('plugin page did not close')), timeoutMs);
    page.once('destroyed', () => {
      clearTimeout(timer);
      resolve();
    });
    page.close();
  })));
}

async function withLibrariesHeld<T>(fromId: string, toId: string, run: () => Promise<T>): Promise<T> {
  requireCurrentPluginInteraction();
  const slot = getGhostLibrarySlot();
  const ids = [fromId, toId];
  const ghostBefore = findGhostForInstanceId(toId);
  const swapOwner = getActiveAppSession();
  const partition = ghostBefore
    ? ownerScopedGhostPartitionForInstalledGhost(ghostBefore, swapOwner)
    : null;
  const result = await withPluginHeldForLibrarySwap({
    stopRuntime: async () => {
      const running = {
        browser: getGhostRuntime().stateOf(toId) === 'running',
        node: getGhostNodeRuntimeBroker().stateOf(toId) === 'running',
      };
      getGhostRuntime().stop(toId);
      await stopPluginAppInstance(toId);
      if (ghostBefore) await stopGhostNodeRuntimeForUpdate(ghostBefore, swapOwner);
      else await getGhostNodeRuntimeBroker().stopAndWait(toId);
      return running;
    },
    notifyPanels: (phase) => broadcastGhostWindowPush('ghosts:library-replaced', { id: toId, phase }),
    closePages: async () => {
      if (partition) await closePartitionPages(electronSession.fromPartition(partition));
    },
    holdLibraries: (on) => {
      for (const id of ids) slot.setRelocating(id, on);
    },
    disposeLibraries: async () => {
      for (const id of ids) await slot.disposeGhost(id);
    },
    clearPartitionStorage: async () => {
      if (partition) await electronSession.fromPartition(partition).clearStorageData();
    },
    restartRuntime: (running) => {
      const ghost = findGhostForInstanceId(toId);
      if (!ghost?.enabled || !isGhostAvailableForActiveSession(installedGhostStoragePart(ghost))) return;
      spawnIfResident(ghost);
      const warn = (error: unknown) => log.warn('plugin restart after library reattach failed', {
        id: toId, error: error instanceof Error ? error.message : String(error),
      });
      if (running.browser && !isResidentBrowserGhost(ghost.manifest)) {
        void getGhostRuntime().spawn(ghost).catch(warn);
      }
      if (running.node && ghost.manifest.node?.lifecycle !== 'resident') {
        void getGhostNodeRuntimeBroker().startForRecovery(ghost).catch(warn);
      }
    },
    warn: (message, error) => log.warn(message, {
      id: toId, error: error instanceof Error ? error.message : String(error),
    }),
  }, run).catch((error: unknown) => {
    if (error instanceof LibrarySwapNeedsRestartError) libraryRestartRequired.add(libraryRestartRequiredKey(toId));
    throw error;
  });
  notifyHostRosterChanged('library-reattach', [toId], swapOwner.dataOwnerId);
  return result;
}

let pendingLegacyLibraryReattach: Promise<void> | null = null;
let legacyLibraryReattachClearOwner: string | null = null;
let legacyLibraryReattachIds: { owner: string; ids: readonly string[] } | null = null;

function finishPendingLegacyLibraryReattach(ghostId?: string): Promise<void> | undefined {
  if (ghostId !== undefined && isOutsideFailedLegacyLibraryReattach(ghostId)) return undefined;
  const running = runPendingLegacyLibraryReattach();
  if (!running || ghostId === undefined) return running;
  return running.catch((error: unknown) => {
    if (!isOutsideFailedLegacyLibraryReattach(ghostId)) throw error;
  });
}

function isOutsideFailedLegacyLibraryReattach(ghostId: string): boolean {
  const known = legacyLibraryReattachIds;
  if (known === null || known.owner !== activeOwnerScopeKey()) return false;
  return !known.ids.includes(ghostId) && !known.ids.includes(libraryStorageKeyFor(ghostId) ?? ghostId);
}

function runPendingLegacyLibraryReattach(): Promise<void> | undefined {
  if (isAppSessionBoundaryPending()) return undefined;
  if (legacyLibraryReattachClearOwner === activeOwnerScopeKey()) return undefined;
  pendingLegacyLibraryReattach ??= (async () => {
    try {
      const ownerKey = activeOwnerScopeKey();
      const assertCurrent = (): void => {
        requireCurrentPluginInteraction();
        if (activeOwnerScopeKey() !== ownerKey || isAppSessionBoundaryPending()) {
          throw new Error('Library reattach owner changed');
        }
      };
      const deps = legacyLibraryReattachDeps(assertCurrent);
      legacyLibraryReattachIds = null;
      const journal = await readLegacyLibraryReattachJournal(deps.journalFile());
      assertCurrent();
      if (journal) {
        legacyLibraryReattachIds = { owner: ownerKey, ids: [journal.fromId, journal.toId] };
        await getGhostManager().runExclusiveMutation(() =>
          withLibrariesHeld(journal.fromId, journal.toId, () => finishLegacyLibraryReattach(journal, deps)));
        await refreshMivoLibraryExtraDirGrant().catch(() => undefined);
      }
      legacyLibraryReattachClearOwner = ownerKey;
      legacyLibraryReattachIds = null;
    } finally {
      pendingLegacyLibraryReattach = null;
    }
  })();
  return pendingLegacyLibraryReattach;
}

export async function reattachLegacyLibraryForActiveOwner(
  ghostId: string,
  expectedTarget: string | null,
  verifySelection?: (candidate: LegacyLibraryCandidate) => Promise<void>,
): Promise<{ ok: boolean; message?: string }> {
  await finishPendingLegacyLibraryReattach();
  return getGhostManager().runExclusiveMutation(async () => {
    const assertCurrent = (): void => {
      requireCurrentPluginInteraction();
      if (expectedTarget === null || ghostLibraryDeleteTargetFor(ghostId) !== expectedTarget) {
        throw new Error('Library 对应的 Plugin 或账号已变化，请重新操作');
      }
    };
    assertCurrent();
    const ghost = findGhostForInstanceId(ghostId);
    const found = ghost ? await findLegacyLibraryCandidate(ghost) : null;
    assertCurrent();
    if (found?.kind !== 'candidate') return { ok: false, message: '没有可以接回的作品数据' };
    const candidate = found;
    await verifySelection?.(candidate);
    assertCurrent();
    legacyLibraryReattachClearOwner = null;
    await withLibrariesHeld(candidate.fromId, candidate.toId, () =>
      startLegacyLibraryReattach(
        { fromId: candidate.fromId, toId: candidate.toId, oldLocation: candidate.oldLocation, now: Date.now() },
        legacyLibraryReattachDeps(assertCurrent),
      ));
    legacyLibraryReattachClearOwner = activeOwnerScopeKey();
    await refreshMivoLibraryExtraDirGrant().catch((error) => {
      log.warn('library extraDirs reattach sync failed', {
        ghostId: candidate.toId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return { ok: true };
  });
}

async function captureLibraryBeforeConfirmation(id: string) {
  const storage = libraryStorageKeyFor(id);
  if (!storage) throwIpcError('INVALID_PARAMS', 'Invalid plugin library');
  const store = getGhostLibraryBindingStore();
  return captureLibrarySelection(() => store.getBinding(storage, { strict: true }),
    record => record ? path.join(record.realPathAtGrant, storage) : ownerScopedUserDataPath('libraries', storage),
    requireCurrentPluginInteraction);
}

function ghostLibraryDeleteTargetFor(ghostId: string): string | null {
  if (isAppSessionBoundaryPending()) return null;
  const approvedTarget = ghostInstallMutationTargetFor(ghostId);
  if (approvedTarget !== null) return approvedTarget;
  const ghost = findGhostForInstanceId(ghostId);
  return JSON.stringify([
    activeOwnerScopeKey(),
    ghost?.dir ?? null,
    ghost?.manifest.id ?? null,
    ghostInstallApprovalToken(ghost?.approval),
    ghost ? deliveryNamespaceFields(ghost) : null,
  ]);
}

export async function deleteGhostLibraryForActiveOwner(
  ghostId: string,
  expectedTarget = ghostLibraryDeleteTargetFor(ghostId),
  selection?: Awaited<ReturnType<typeof captureLibraryBeforeConfirmation>>,
): Promise<{ ok: boolean; message?: string }> {
  return getGhostManager().runExclusiveMutation(() =>
    deleteGhostLibraryLocked(ghostId, expectedTarget, selection),
  );
}

async function deleteGhostLibraryLocked(
  ghostId: string,
  expectedTarget: string | null,
  selection?: Awaited<ReturnType<typeof captureLibraryBeforeConfirmation>>,
): Promise<{ ok: boolean; message?: string }> {
  const storagePart = libraryStorageKeyFor(ghostId);
  if (!storagePart) return { ok: false, message: '非法插件 id' };
  const assertCurrent = (): void => {
    requireCurrentPluginInteraction();
    if (expectedTarget === null || ghostLibraryDeleteTargetFor(ghostId) !== expectedTarget) {
      throw new Error('Library 对应的 Plugin 或账号已变化，请重新确认删除');
    }
  };
  assertCurrent();
  await selection?.assertCurrent();
  assertCurrent();
  const slot = getGhostLibrarySlot();
  slot.setRelocating(storagePart, true);
  try {
    await slot.disposeGhost(storagePart);
    assertCurrent();
    const result = await trashGhostLibrary(storagePart, {
      assertCurrent,
      assertSource: selection?.assertRoot,
      resolveLibraryRoot: async (id) => {
        const resolution = await getGhostLibraryBindingStore().resolveLibraryRoot(id);
        assertCurrent();
        const root = resolution.kind === 'custom' ? resolution.root : ownerScopedUserDataPath('libraries', id);
        if (!root) return null;
        try {
          await assertLibraryMetaOwner(root, id);
        } catch {
          return null;
        }
        assertCurrent();
        return root;
      },
      trashRoot: () => {
        assertCurrent();
        return ownerScopedUserDataPath('libraries-trash');
      },
      removeBinding: async (id) => {
        assertCurrent();
        await getGhostLibraryBindingStore().removeBinding(id, selection?.assertRecord);
      },
      log,
    });
    if (result.ok) {
      await refreshMivoLibraryExtraDirGrant().catch((error) => {
        log.warn('library extraDirs delete sync failed', {
          ghostId: storagePart,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return { ok: true };
    }
    return { ok: false, message: result.message };
  } finally {
    slot.setRelocating(storagePart, false);
  }
}

let libraryBindingStoreSingleton: LibraryBindingStore | null = null;

export function getGhostLibraryBindingStore(): LibraryBindingStore {
  if (!libraryBindingStoreSingleton) {
    libraryBindingStoreSingleton = new LibraryBindingStore({
      assertCurrent: requireCurrentPluginInteraction,
      getFile: () => ownerScopedUserDataPath('libraries-binding.json'),
      getManagedRoots: () => [app.getPath('userData')],
      getDefaultRoot: (ghostId) => ownerScopedUserDataPath('libraries', ghostId),
      log,
    });
  }
  return libraryBindingStoreSingleton;
}

function rejectReservedPublisherSlug(id: string): void {
  if (!isReservedConnectionPluginSlug(id)) return;
  throwIpcError('GHOST_ID_RESERVED', `id "${id}" 是主机保留的发布者身份,不可装入`);
}

function rejectReservedGhostId(id: string): void {
  rejectReservedPublisherSlug(id);
}

export function rejectReservedGhostIdForCustomMarket(id: string): void {
  rejectReservedGhostId(id);
}

function rejectUnauthorizedTokenBroker(
  manifest: GhostManifest,
  overrides?: GhostFirstPartyFactsOverrides,
): void {
  const brokerSlugs = [...new Set(
    (manifest.network?.secrets ?? [])
      .map((s) => s.oauth?.tokenBroker)
      .filter((slug): slug is string => slug !== undefined),
  )];
  if (brokerSlugs.length === 0) return;
  if (brokerSlugs.every((slug) => isGhostTokenBrokerAuthorized(manifest.id, 'install', overrides, slug))) return;
  const authorizationError = ghostTokenBrokerInstallError();
  throwIpcError(
    authorizationError.code,
    `id "${manifest.id}" 声明了 oauth.tokenBroker——${authorizationError.reason}`,
  );
}

function rejectBrokerWithoutDeclaredRedirectPort(manifest: GhostManifest): void {
  const error = ghostBrokerRedirectPortInstallError(manifest);
  if (error) throwIpcError(error.code, error.reason);
}

function throwInstallError(rejection: InstallRejection): never {
  switch (rejection.code) {
    case 'source-not-found':
      throwIpcError('NOT_FOUND', rejection.reason);
    case 'file-invalid':
      throwIpcError('GHOST_FILE_INVALID', rejection.reason);
    case 'host-unsupported':
      throwIpcError('GHOST_HOST_UNSUPPORTED', rejection.reason);
    case 'already-installed':
      throwIpcError('ALREADY_EXISTS', rejection.reason);
    case 'not-installed':
      throwIpcError('NOT_FOUND', rejection.reason);
    case 'command-conflict':
      throwIpcError('GHOST_COMMAND_CONFLICT', rejection.reason);
    case 'state-changed':
      throwIpcError('PRECONDITION_FAILED', rejection.reason);
    case 'namespace-migration-pending':
      throwIpcError('PRECONDITION_FAILED', rejection.reason);
    case 'uninstall-cleanup-pending':
      throwIpcError('GHOST_REINSTALL_CLEANUP_PENDING', rejection.reason);
    case 'uninstall-startup-cleanup-pending':
      throwIpcError('GHOST_REINSTALL_STARTUP_CLEANUP_PENDING', rejection.reason);
    default:
      throwIpcError('INTERNAL', rejection.reason);
  }
}

function throwUninstallError(rejection: UninstallRejection): never {
  switch (rejection.code) {
    case 'invalid-id':
      throwIpcError('INVALID_PARAMS', rejection.reason);
    case 'not-installed':
      throwIpcError('NOT_FOUND', rejection.reason);
    case 'feature-retired':
    case 'approval-required':
      throwIpcError('PRECONDITION_FAILED', rejection.reason);
    default:
      throwIpcError('INTERNAL', rejection.reason);
  }
}

export const installAndDock = createDesktopGhostPackageInstaller({
  captureCommitNotification: () => {
    const { dataOwnerId, generation } = getActiveAppSession();
    return (ghost, fresh) => {
      const instanceKey = installedGhostStoragePart(ghost);
      notifyHostRosterChanged('install', [instanceKey], dataOwnerId);
      const current = getActiveAppSession();
      if (fresh && current.dataOwnerId === dataOwnerId && current.generation === generation)
        return notePluginRosterInstallation(instanceKey);
    };
  },
  reject: rejection => throwInstallError(rejection),
  rememberAddition: instanceKey => recordGhostAdded(instanceKey),
  rememberUpdate: instanceKey => recordGhostUpdated(instanceKey),
  startIfResident: ghost => spawnIfResident(ghost),
  bindUsage: ghost => bindPluginUsage(ghost),
  warn: message => log.warn(message),
});

type InspectedGhostPackage = Exclude<
  Awaited<ReturnType<GhostManager['inspect']>>,
  { rejection: InstallRejection }
>;

function readLocalGhostUpdateSource(
  manager: GhostManager,
  previousGhost: InstalledGhost,
  inspected: InspectedGhostPackage,
  installOrigin?: 'agent-forge',
): GhostLocalUpdateSourceDecision & {
  marketRecord: PluginMarketInstallationRecord | null;
  authorizationOverrides: GhostFirstPartyFactsOverrides;
} {
  const pendingUninstall = manager.startupUninstallRejection(installedGhostPhysicalRelId(previousGhost));
  if (pendingUninstall) throwInstallError(pendingUninstall);
  const instanceId = installedGhostStoragePart(previousGhost);
  const receipt = previousGhost.approval.state === 'approved'
    ? manager.readApprovedInstallReceipt(instanceId, previousGhost.approval.revision)
    : null;
  let marketRecord: PluginMarketInstallationRecord | null;
  try {
    marketRecord = getPluginMarketLedger().bind(
      ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
    ).installationForPlugin({
      ghostId: previousGhost.manifest.id,
      ...deliveryNamespaceFields(previousGhost),
    });
  } catch {
    throwIpcError('INTERNAL', 'Unable to verify the installed Plugin source');
  }
  if (previousGhost.namespace === null && marketRecord?.installed && marketRecord.source === 'market')
    throwIpcError('PRECONDITION_FAILED', '市场版不能被本地开发包覆盖，请安装 local 开发副本');
  const nextOrigin = installOrigin ?? 'manual';
  const decision = classifyGhostLocalUpdateSource({
    existingSourceChanged: Boolean(marketRecord?.installed),
    nextInstallOrigin: nextOrigin,
    previousApprovedReceipt: receipt,
    inspectedPackage: {
      ghostId: inspected.manifest.id,
      namespace: hasDeliveryNamespace(previousGhost) ? previousGhost.namespace : null,
      packageSha256: inspected.packageSha256,
      trust: inspected.trust,
    },
  });
  return {
    ...decision,
    marketRecord,
    authorizationOverrides: {
      ...(hasDeliveryNamespace(previousGhost) ? { namespace: previousGhost.namespace } : {}),
      installOrigin: nextOrigin,
      marketRecord: null,
      trustedSource: null,
      legacyFirstPartyEligible: decision.legacyFirstPartyEligible,
    },
  };
}

async function stopGhostNodeRuntimeForUpdate(
  previousGhost: InstalledGhost,
  expectedOwner = getActiveAppSession(),
  reason?: 'plugin-update',
  localUpdateReleased?: Promise<void>,
): Promise<void> {
  return stopRuntimeForUpdate(previousGhost, installedGhostStoragePart(previousGhost), reason, localUpdateReleased, {
    retirement: pluginRetirement,
    broker: getGhostNodeRuntimeBroker(),
    ownerIsCurrent: () => isSameGhostMutationOwner(expectedOwner),
    findApproved: id => findGhostForUsageInstance(id),
    findInstalled: id => findGhostForInstanceId(id),
    spawnIfResident: ghost => spawnIfResident(ghost),
    logRecovery: ghostId => log.info('restoring plugin after its processes exited following a failed update stop', { ghostId }),
  });
}

async function updateLocalGhostPackageLocked(
  manager: GhostManager,
  cindyFilePath: string,
  inspected: InspectedGhostPackage,
  expectedPackageSha256: string,
  expectedInstalledApproval: string,
  expectedInstalledInstanceId: string,
  consent: GhostInstallConsentDecision,
  installOrigin?: 'agent-forge',
  isCurrent?: () => boolean,
  expectedSourceChanged?: boolean,
  manifestSource?: 'stored-release',
  beforeStart?: (ghost: InstalledGhost) => void,
  expectedLegacyForgePackageSha256?: string,
): Promise<InstalledGhost> {
  if (isCurrent?.() === false) {
    throwIpcError(
      'PRECONDITION_FAILED',
      '任务权限已变化，这次插件安装授权已失效。请用当前任务权限重试。',
    );
  }
  const mutationOwner = captureGhostMutationOwner();
  const runtime = getGhostRuntime();
  const marketLedger = getPluginMarketLedger().bind(
    ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
  );
  const previousGhost = findInstalledGhostForLocalUpdate(
    manager.list(), inspected.manifest.id, expectedInstalledInstanceId, expectedInstalledApproval,
  );
  if (!previousGhost) throwIpcError('PRECONDITION_FAILED', '目标插件实例已变化，请刷新后重试');
  if (installOrigin !== 'agent-forge' && isOrganizationPluginNamespace(previousGhost.namespace)) {
    throwIpcError('PRECONDITION_FAILED', '本地文件不能更新企业插件实例，请安装 local 开发副本');
  }
  const instanceId = installedGhostStoragePart(previousGhost);
  const approval = verifyGhostPackageApproval(consent, previousGhost, inspected.manifest, expectedPackageSha256);
  const { marketRecord, sourceChanged, authorizationOverrides } = readLocalGhostUpdateSource(
    manager, previousGhost, inspected, installOrigin,
  );
  if (expectedSourceChanged !== undefined && sourceChanged !== expectedSourceChanged)
    throwIpcError('PRECONDITION_FAILED', '插件来源在确认后已变化，请重新选择');
  if (expectedLegacyForgePackageSha256 !== undefined && (sourceChanged || marketRecord !== null)) {
    throwIpcError('PRECONDITION_FAILED', '旧 Forge 插件来源已变化，请重新检查');
  }
  if (sourceChanged) assertGhostRelocationIdle(instanceId);
  rejectUnauthorizedTokenBroker(inspected.canonicalManifest, authorizationOverrides);
  const { updateReleased, releaseSync } = trackUpdateRelease(pluginDeviceSync.beginMutation(instanceId));
  let releaseBrowserUpdate: (() => void) | undefined;
  let releaseAdmission: (() => void) | undefined;
  const resumeAfterUpdate = (ghost: InstalledGhost) => { releaseAdmission?.(); spawnIfResident(ghost); };
  try {
    releaseBrowserUpdate = await getGhostBrowserExtensionSlot().prepareUpdate(instanceId);
    const recheckOwner = beginGhostMutation(mutationOwner);
    recheckOwner();
    if (isCurrent?.() === false) throwIpcError('PRECONDITION_FAILED', 'Plugin install authorization changed');
    assertGhostEngineInterruptionConsent(consent, previousGhost);
    releaseAdmission = pluginRetirement.holdAdmission(instanceId);
    await stopGhostNodeRuntimeForUpdate(previousGhost, mutationOwner, 'plugin-update', updateReleased);
    runtime.stop(instanceId);
    try {
      await stopPluginAppInstance(instanceId);
    } catch (error) {
      resumeAfterUpdate(previousGhost);
      throw error;
    }
    const previousPageSourceKey = getPluginSessionCleanupKey(previousGhost);
    const detachMarketRecord = Boolean(marketRecord?.installed);
    const restoreMarketRecord = (): void => {
      if (!detachMarketRecord || !marketRecord) return;
      try {
        marketLedger.restoreInstallation(marketRecord);
      } catch (error) {
        log.error('failed to restore Plugin market provenance after local update failure', {
          ghostId: inspected.manifest.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    if (detachMarketRecord && marketRecord) {
      try {
        marketLedger.markRemovedRecord(marketRecord, null);
      } catch (error) {
        restoreMarketRecord();
        resumeAfterUpdate(previousGhost);
        log.warn('failed to detach Plugin market provenance before local update', {
          ghostId: inspected.manifest.id,
          error: error instanceof Error ? error.message : String(error),
        });
        throwIpcError('INTERNAL', 'Unable to detach the installed Plugin source');
      }
    }
    getGhostAgentSlot().clearGhost(instanceId);
    getGhostErrandSlot().clearGhost(instanceId);
    const archiveUpdateOption = sourceArchiveOptions(sourceChanged);
    let result: Awaited<ReturnType<typeof manager.update>>;
    let packagePlaced = false;
    try {
      result = await manager.update(cindyFilePath, {
          withCredentialMutation: sourceChanged ? undefined : run => withActiveOwnerGhostOauthMutationLock(instanceId, run),
          manifestSource,
          ...approval,
          expectedInstalledApproval,
          expectedInstalledInstanceId: instanceId,
          ...(expectedLegacyForgePackageSha256 !== undefined ? { expectedLegacyForgePackageSha256 } : {}),
          installOrigin: installOrigin ?? 'manual',
          ...archiveUpdateOption,
          ...deliveryNamespaceFields(previousGhost),
          beforePackageCommit: () => {
            if (isCurrent?.() === false) throwIpcError('PRECONDITION_FAILED', 'Plugin operation is no longer current');
            return getGhostOauthAccountManager().prepareAccountsForChangedClients(
              previousGhost.manifest, inspected.canonicalManifest, instanceId,
            );
          },
          onPackagePlaced: () => {
            packagePlaced = true;
          },
        });
    } catch (err) {
      if (!packagePlaced) {
        restoreMarketRecord();
        resumeAfterUpdate(previousGhost);
        throw err;
      }
      const placed = findInstalledGhostByInstanceId(manager.list(), instanceId) ??
        manager.list().find((ghost) => ghost.dir === previousGhost.dir);
      if (!placed) throw err;
      log.warn('local ghost post-placement notification failed', {
        ghostId: inspected.manifest.id,
        error: err instanceof Error ? err.message : String(err),
      });
      result = { ghost: placed };
    }
    if ('rejection' in result) {
      if (!(result.rejection.code === 'io' && result.rejection.rollbackFailed)) {
        restoreMarketRecord();
        resumeAfterUpdate(previousGhost);
      }
      throwInstallError(result.rejection);
    }
    notifyHostRosterChanged('update', [instanceId], mutationOwner.dataOwnerId);
    if (installOrigin !== 'agent-forge' || sourceChanged) {
      try {
        await revokeForgeInstallAutoConsent(instanceId, () => {
          const release = beginGhostMutation(mutationOwner);
          release();
        });
      } catch {
        log.warn('plugin forge auto consent cleanup unavailable');
      }
    }
    try { recordGhostUpdated(installedGhostStoragePart(result.ghost)); }
    catch { log.warn('ghost update history unavailable'); }
    runtime.resetFuse(instanceId);
    if (result.ghost.namespaceState === 'unconfirmed') {
      recheckOwner();
      result = { ghost: await manager.confirmUpdatedInstanceNamespace(result.ghost) };
    }
    try {
      await clearStalePluginPageActivityOnKeyChange(
        {
          pluginId: instanceId,
          sourceKey: previousPageSourceKey,
          ...(archiveUpdateOption.sourceStateArchiveId
            ? { archivedPluginId: archiveUpdateOption.sourceStateArchiveId }
            : {}),
        },
        {
          pluginId: installedGhostStoragePart(result.ghost),
          sourceKey: getPluginSessionInstallationKey(result.ghost),
          approvalRevision: result.ghost.approval.state === 'approved' ? result.ghost.approval.revision : undefined,
        },
        pluginPageActivityCleaner,
      );
    } catch {
      log.warn('Could not clear stale activity for updated plugin pages', { id: archiveUpdateOption.sourceStateArchiveId ?? instanceId });
    }
    beforeStart?.(result.ghost);
    resumeAfterUpdate(result.ghost);
    await bindPluginUsage(result.ghost,
      !detachMarketRecord && previousGhost?.approval.state === 'approved' ? previousGhost.approval.revision : undefined);
    return result.ghost;
  } finally {
    releaseAdmission?.();
    releaseBrowserUpdate?.();
    try { broadcastGhostsChanged(manager.list()); }
    finally { releaseSync(); }
  }
}

export async function updatePersonalLocalPlugins() {
  if (app.isPackaged || !ownsPersonalBuildMonitor())
    throw new Error('Personal plugin updates require the developer supervisor');
  const owner = captureGhostMutationOwner();
  const scope = activeOwnerScopeKey();
  const isCurrent = () => activeOwnerScopeKey() === scope && !isAppSessionBoundaryPending();
  if (!owner.dataOwnerId) return { state: 'deferred', reason: 'No active data owner' };
  const manager = getGhostManager();
  return applyPersonalPluginUpdates(path.join(app.getAppPath(), 'resources', 'personal-plugins'), {
    isCurrent,
    findLocal: id => findInstalledGhostForDeliveryTarget(manager.list(), { ghostId: id, namespace: LOCAL_PLUGIN_NAMESPACE }),
    update: async (target, source, entry) => {
      const release = beginGhostMutation(owner);
      let temp: string | undefined;
      try {
        const recordFile = ownerScopedUserDataPath('personal-plugins', 'applied', `${entry.id}.json`);
        let previous: { sourceHash?: string; revision?: string; installedHash?: string } = {};
        try { previous = JSON.parse(await fs.promises.readFile(recordFile, 'utf8')); } catch { }
        if (previous.sourceHash === entry.contentHash && previous.revision === ghostInstallApprovalToken(target.approval) &&
            previous.installedHash === await personalPluginContentHash(target.dir)) return target;
        temp = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'cindy-personal-plugin-'));
        const approval = ghostInstallApprovalToken(target.approval), instance = installedGhostStoragePart(target);
        const file = path.join(temp, 'update.cindy');
        const packed = await packGhostDirToFile(source, file, source);
        if (!packed.ok) throw new Error(packed.message);
        if (await personalPluginContentHash(source) !== entry.contentHash) throw new Error('Personal plugin source changed while packing');
        const inspected = await manager.inspect(file);
        if ('rejection' in inspected) throwInstallError(inspected.rejection);
        if (inspected.manifest.id !== entry.id || inspected.manifest.version !== entry.version) throw new Error('Personal plugin package identity changed');
        return await withGhostInstallLock(entry.id, async () => {
          if (!isCurrent()) throw new Error('Personal plugin owner changed');
          const current = findInstalledGhostForLocalUpdate(manager.list(), entry.id, instance, approval);
          if (!current || current.namespace !== LOCAL_PLUGIN_NAMESPACE || current.namespaceState !== 'confirmed') throw new Error('Personal local installation changed');
          assertGhostRelocationIdle(instance);
          const receipt = current.approval.state === 'approved' ? manager.readApprovedInstallReceipt(instance, current.approval.revision) : null;
          const origin = receipt?.installOrigin === 'agent-forge' ? 'agent-forge' as const : undefined;
          const updateSource = readLocalGhostUpdateSource(manager, current, inspected, origin);
          if (updateSource.sourceChanged) throw new Error('Personal plugin update requires explicit source-change confirmation');
          const consent = await obtainGhostInstallConsent({ mode: 'automatic' }, current, inspected.manifest, inspected.packageSha256);
          const backup = await snapshotInstalledGhostPackage(instance, { listInstalled: () => [current] });
          if (backup.status !== 'prepared') throw new Error('Unable to preserve the previous local plugin package');
          const backupHash = createHash('sha256').update(backup.bytes).digest('hex');
          const backupFile = ownerScopedUserDataPath('personal-plugins', 'backups', `${entry.id}-${backupHash}.cindy`);
          await fs.promises.mkdir(path.dirname(backupFile), { recursive: true, mode: 0o700 });
          try { await fs.promises.writeFile(backupFile, backup.bytes, { flag: 'wx', mode: 0o600, flush: true }); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
          if (createHash('sha256').update(await fs.promises.readFile(backupFile)).digest('hex') !== backupHash)
            throw new Error('Previous personal plugin backup verification failed');
          const backupInspection = await manager.inspect(backupFile);
          if ('rejection' in backupInspection) throwInstallError({
            ...backupInspection.rejection,
            reason: `Previous plugin backup cannot be imported; keeping the current installation: ${backupInspection.rejection.reason}`,
          });
          if (!isCurrent()) throw new Error('Personal plugin owner changed');
          assertGhostRelocationIdle(instance);
          const updated = await updateLocalGhostPackageLocked(manager, file, inspected, inspected.packageSha256,
            approval, instance, consent, origin, isCurrent, false);
          const actual = findInstalledGhostByInstanceId(manager.list(), instance);
          const installedReceipt = actual?.approval.state === 'approved' ? manager.readApprovedInstallReceipt(instance, actual.approval.revision) : null;
          if (!actual || installedReceipt?.packageSha256 !== inspected.packageSha256) throw new Error('Personal plugin installed package verification failed');
          const installedHash = await personalPluginContentHash(actual.dir);
          await fs.promises.mkdir(path.dirname(recordFile), { recursive: true, mode: 0o700 });
          atomicWriteFileSync(recordFile, JSON.stringify({ version: 1, sourceHash: entry.contentHash,
            revision: ghostInstallApprovalToken(actual.approval), installedHash, backupFile,
            packageSha256: inspected.packageSha256, at: Date.now() }));
          return updated;
        });
      } finally {
        try { if (temp) await fs.promises.rm(temp, { recursive: true, force: true }); }
        finally { release(); }
      }
    },
  });
}

function syncForgeDebugIdentityConfirmation(
  ghost: InstalledGhost,
  namespace: string | null,
  confirmed: boolean,
): void {
  if (namespace !== LOCAL_PLUGIN_NAMESPACE) return;
  const instanceKey = installedGhostStoragePart(ghost);
  try {
    const store = getDebugIdentityConfirmationStore();
    const identity = confirmed ? readInstalledGhostManifestIdentity(instanceKey) : null;
    const confirmation = identity ? debugIdentityConfirmationFor({
      approval: (getGhostManager().findInstalledInstance(instanceKey) ?? ghost).approval,
      packageSha256: getGhostManager().approvedInstallEvidence(instanceKey)?.packageSha256,
      rawManifestSha256: identity.rawManifestSha256,
      hosts: declaredOidcTokenHosts(identity.manifest),
    }) : null;
    if (confirmation) store.record(instanceKey, confirmation);
    else store.clear(instanceKey);
  } catch {
    log.warn('plugin debug identity confirmation unavailable', { ghostId: instanceKey });
  }
}

export async function installOrUpdateLocalGhostPackageFromForge(
  cindyFilePath: string,
  expected: {
    ghostId: string;
    packageSha256: string;
    consentPrompt: GhostInstallConsentPrompt;
    mutationOwner: ActiveAppSession;
    canonicalSourceDir?: string;
    isCurrent?: () => boolean;
    targetInstanceId?: string;
    installCopy?: boolean;
    namespace?: string | null;
  },
): Promise<{ ghost: InstalledGhost; action: 'installed' | 'updated'; sourceChanged?: boolean }> {
  const manager = getGhostManager();
  const inspected = await manager.inspect(cindyFilePath);
  if ('rejection' in inspected) throwInstallError(inspected.rejection);
  if (
    inspected.manifest.id !== expected.ghostId ||
    inspected.packageSha256 !== expected.packageSha256
  ) {
    throwIpcError('GHOST_FILE_INVALID', '插件文件在打包后发生了变化，请重新安装');
  }
  rejectReservedGhostId(inspected.manifest.id);
  rejectBrokerWithoutDeclaredRedirectPort(inspected.manifest);

  const releaseInspection = beginGhostMutation(expected.mutationOwner);
  releaseInspection();
  if (expected.isCurrent?.() === false) throwIpcError('PRECONDITION_FAILED', 'Plugin operation is no longer current');
  const authState = getAuthState();
  const user = authState.isAuthenticated ? authState.user : null;
  const membershipKind = user?.membershipKind ?? 'personal';
  const installOrigin = forgeInstallOriginForMembership(membershipKind);
  const currentNamespace = membershipKind === 'org' && user?.orgSlug && isValidPluginNamespace(user.orgSlug) ? user.orgSlug : null;
  const canonicalSourceDir =
    typeof expected.canonicalSourceDir === 'string' &&
    expected.canonicalSourceDir.trim().length > 0 &&
    !expected.canonicalSourceDir.includes('\0')
      ? expected.canonicalSourceDir
      : undefined;
  const readLegacySource = (ghost: InstalledGhost) => readLocalGhostUpdateSource(manager, ghost, inspected, 'agent-forge');
  const resolveForgeConsentStep = async (allowRecheck: boolean) => {
    const legacyForge = resolveLegacyForgeUpdateTarget(manager, inspected.manifest.id, expected, readLegacySource);
    const target = legacyForge
      ? { namespace: LOCAL_PLUGIN_NAMESPACE, installed: legacyForge.ghost }
      : resolveForgeInstallTarget(manager.list(), inspected.manifest.id, currentNamespace, expected);
    const forgeNamespace = target.namespace;
    const existingForForge = target.installed;
    const receiverApproval = existingForForge ? ghostInstallApprovalToken(existingForForge.approval) : null;
    const updateSource = existingForForge ? readLocalGhostUpdateSource(manager, existingForForge, inspected, installOrigin) : null;
    const targetContext = ghostInstallTargetContext(manager.list(), inspected.manifest.id, forgeNamespace, existingForForge, updateSource?.sourceChanged === true);
    if (!existingForForge && !isValidNewGhostId(inspected.manifest.id)) {
      throwIpcError('GHOST_FILE_INVALID', '新建插件 id 必须以小写字母开头，只能包含小写字母、数字和连字符，最长 32 个字符');
    }
    rejectUnauthorizedTokenBroker(inspected.canonicalManifest, updateSource
      ? updateSource.authorizationOverrides
      : {
      ...(installOrigin ? { installOrigin } : {}),
      namespace: forgeNamespace ?? null,
    });
    const targetStoragePart = existingForForge
      ? installedGhostStoragePart(existingForForge)
      : canonicalSourceDir && allowRecheck ? manager.plannedForgeInstanceKey(inspected.manifest.id, forgeNamespace) : null;
    const autoApproveForge = Boolean(
      canonicalSourceDir &&
      !targetContext.sourceChanged &&
      targetStoragePart &&
      isApprovedForgeInstallReceiver(manager.readApprovedInstallReceipt?.bind(manager), existingForForge) &&
      hasForgeInstallAutoConsent(targetStoragePart, canonicalSourceDir),
    );
    const allowAlwaysForForge = Boolean(canonicalSourceDir && !targetContext.sourceChanged && !autoApproveForge);
    const recheckController = allowRecheck && allowAlwaysForForge ? new AbortController() : null;
    const unsubscribeRecheck = recheckController && targetStoragePart && canonicalSourceDir
      ? subscribeForgeInstallAutoConsentGrant(targetStoragePart, canonicalSourceDir, () => {
        recheckController.abort(FORGE_ALWAYS_ALLOW_RECHECK_ABORT_REASON);
      })
      : null;
    try {
      const consent = await obtainGhostInstallConsent(
        { mode: 'prompt', prompt: expected.consentPrompt, initiator: 'agent', origin: 'forge', trust: inspected.trust.level,
          pluginScope: forgeNamespace === LOCAL_PLUGIN_NAMESPACE && membershipKind === 'personal' ? 'public' : 'organization',
          force: targetContext.sourceChanged,
          autoApproveForge,
          allowAlwaysForForge,
          ...(recheckController ? { recheckSignal: recheckController.signal } : {}),
          target: targetContext },
        existingForForge,
        inspected.manifest,
        inspected.packageSha256,
      );
      return { legacyForge, forgeNamespace, existingForForge, receiverApproval, updateSource, consent };
    } finally {
      unsubscribeRecheck?.();
    }
  };
  const { legacyForge, forgeNamespace, existingForForge, receiverApproval, updateSource, consent } =
    await resolveForgeConsentStep(true).catch((error) => {
      if (error instanceof GhostInstallConsentRecheckError) {
        const releaseRecheck = beginGhostMutation(expected.mutationOwner);
        releaseRecheck();
        if (expected.isCurrent?.() === false) {
          throwIpcError('PRECONDITION_FAILED', 'Plugin operation is no longer current');
        }
        return resolveForgeConsentStep(false);
      }
      throw error;
    });
  const confirmFacts = legacyForge
    ? forgeOidcInstallConfirmFacts(inspected.manifest, membershipKind, 'other')
    : forgeOidcInstallConfirmFacts(inspected.manifest, forgeNamespace === null ? 'personal' : membershipKind, forgeNamespace === LOCAL_PLUGIN_NAMESPACE ? 'local' : 'other');
  const oidcConfirm = await confirmForgeOidcInstall(
    confirmFacts,
    (facts) => ensureForgeOidcInstallConfirmBridge().request(facts),
  );
  if (oidcConfirm === 'unavailable') {
    throwIpcError('PRECONDITION_FAILED', '当前无法显示企业身份使用确认，请稍后重试');
  }
  if (oidcConfirm === 'cancelled') {
    throwIpcError('MUTATION_CANCELLED', '用户取消了企业身份插件安装');
  }
  if (oidcConfirm === 'debug-declined') {
    log.info('forge debug identity not confirmed; installing without it', { ghostId: inspected.manifest.id });
  }
  if (expected.isCurrent?.() === false) {
    throwIpcError(
      'PRECONDITION_FAILED',
      '任务权限已变化，这次插件安装授权已失效。请用当前任务权限重试。',
    );
  }

  return withGhostInstallLock(inspected.manifest.id, async () => {
    if (expected.isCurrent?.() === false) {
      throwIpcError(
        'PRECONDITION_FAILED',
        '任务权限已变化，这次插件安装授权已失效。请用当前任务权限重试。',
      );
    }
    const releaseMutation = beginGhostMutation(expected.mutationOwner);
    try {
      const currentLegacy = legacyForge ? resolveLegacyForgeUpdateTarget(manager, inspected.manifest.id, expected, readLegacySource) : null;
      if (legacyForge && currentLegacy?.packageSha256 !== legacyForge.packageSha256) {
        throwIpcError('PRECONDITION_FAILED', '旧 Forge 插件实例已变化，请重新检查');
      }
      const installed = currentLegacy ? currentLegacy.ghost : findInstalledGhostForDeliveryTarget(
        manager.list(),
        { ghostId: inspected.manifest.id, namespace: forgeNamespace },
      );
      if ((installed ? ghostInstallApprovalToken(installed.approval) : null) !== receiverApproval ||
          (installed && existingForForge && installedGhostStoragePart(installed) !== installedGhostStoragePart(existingForForge))) {
        throwIpcError('PRECONDITION_FAILED', '目标插件在确认后已变化，请重新选择');
      }
      const debugConfirmed = oidcConfirm === 'debug-confirmed';
      const recordDebugConfirmation = (ghost: InstalledGhost) =>
        syncForgeDebugIdentityConfirmation(ghost, legacyForge ? null : forgeNamespace, debugConfirmed);
      const assertForgeOwnerCurrent = () => {
        const release = beginGhostMutation(expected.mutationOwner);
        release();
      };
      const syncForgeAutoConsentInLock = async (ghost: InstalledGhost, sourceChanged: boolean) => {
        if (sourceChanged || !canonicalSourceDir) return;
        const storagePart = installedGhostStoragePart(ghost);
        if (consent.mode === 'confirmed' && consent.grantForgeAlwaysAllow === true) {
          try {
            await grantForgeInstallAutoConsent(
              storagePart,
              {
                ghostId: ghost.manifest.id,
                namespace: ghost.namespace ?? null,
                sourceDir: canonicalSourceDir,
              },
              assertForgeOwnerCurrent,
            );
          } catch {
            log.warn('plugin forge auto consent persistence unavailable');
          }
          return;
        }
        try {
          await revokeForgeInstallAutoConsentIfDifferentSourceDir(
            storagePart,
            canonicalSourceDir,
            assertForgeOwnerCurrent,
          );
        } catch {
          log.warn('plugin forge auto consent cleanup unavailable');
        }
      };
      if (!installed) {
        const ghost = await installAndDock(manager, cindyFilePath, {
          ghostId: inspected.manifest.id,
          enable: true,
          expectedPackageSha256: expected.packageSha256,
          consent: { decision: consent, manifest: inspected.manifest },
          ...(installOrigin ? { installOrigin } : {}),
          namespace: forgeNamespace,
          beforeStart: recordDebugConfirmation,
        }).then((installedGhost) => {
          try {
            markGhostRecommendationInstalled(installedGhostStoragePart(installedGhost));
          } catch {
            log.warn('ghost recommendation install history unavailable');
          }
          return installedGhost;
        });
        await syncForgeAutoConsentInLock(ghost, false);
        return { ghost, action: 'installed' as const };
      }
      const ghost = await updateLocalGhostPackageLocked(
        manager,
        cindyFilePath,
        inspected,
        expected.packageSha256,
        ghostInstallApprovalToken(installed.approval),
        installedGhostStoragePart(installed),
        consent,
        installOrigin,
        expected.isCurrent,
        updateSource?.sourceChanged,
        undefined,
        recordDebugConfirmation,
        legacyForge?.packageSha256,
      );
      await syncForgeAutoConsentInLock(ghost, updateSource?.sourceChanged === true);
      return {
        ghost,
        action: 'updated' as const,
        sourceChanged: updateSource?.sourceChanged === true,
      };
    } finally {
      releaseMutation();
    }
  });
}

export interface MarketGhostPackageCommitEvidence {
  rawManifestSha256: string;
  legacyManifestDigest: string;
  canonicalManifest: GhostManifest;
}

export async function confirmLegacyLibraryReattach(plugin: {
  ghostId: string;
  namespace: string | null;
  pluginId: string;
  name: string;
  iconDataUrl?: string;
}): Promise<boolean> {
  const { ghostId, namespace, pluginId } = plugin;
  if (namespace === null || !isValidGhostId(ghostId)) return false;
  if (!getGhostManager().canOfferBareReclaim(ghostId, namespace, pluginId)) return false;
  if (getNamespaceMigrationHost().canReclaimLegacyBareInstance({ ghostId, namespace, pluginId })) return false;
  const leftover = fs.existsSync(ownerScopedUserDataPath('libraries', ghostId)) ||
    (await getGhostLibraryBindingStore().getBinding(ghostId)) !== null;
  if (!leftover) return false;
  const target = selectGhostConfirmWindow();
  if (!target) return false;
  if (target.isMinimized()) target.restore();
  if (!target.isVisible()) target.show();
  target.focus();
  return requestHostGhostConfirm(
    {
      ghostId,
      ghostName: plugin.name,
      ...(plugin.iconDataUrl ? { iconDataUrl: plugin.iconDataUrl } : {}),
      title: t('settings.ghosts.library.reattachTitle'),
      body: t('settings.ghosts.library.reattachDescription'),
      confirmText: t('settings.ghosts.library.reattachConfirm'),
      cancelText: t('settings.ghosts.library.reattachSkip'),
      danger: false,
    },
    target.webContents.id,
  );
}

export async function installOrUpdateMarketGhostPackage(
  cindyFilePath: string,
  expected: {
    ghostId: string;
    simulatorPreviousRelId?: string;
    simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
    version: string;
    namespace?: string | null;
    sourceChanged?: boolean;
    expectedInstalledApproval?: string;
    pendingMarketRecord?: GhostFirstPartyPendingMarketRecord;
    pluginId?: string;
    reclaimLegacyBareInstance?: boolean;
    manifestCap?: GhostManifest;
    beforeCommitInLock?: () => void;
    beforeRuntimeStopInLock?: () => void;
    assertCurrent?: () => void;
    onPackagePlacedInLock?: () => void;
    afterCommitInLock?: (
      installed: InstalledGhost,
      evidence: MarketGhostPackageCommitEvidence,
    ) => void | Promise<void>;
    officialCindyGithub?: boolean;
    consent: GhostInstallConsentDecision;
  },
): Promise<InstalledGhost> {
  return withGhostInstallLock(expected.ghostId, () =>
    expected.simulatorPreviousRelId
      ? withGhostInstallLock(LEGACY_SIMULATOR_ID, () => installOrUpdateMarketGhostPackageLocked(cindyFilePath, expected))
      : installOrUpdateMarketGhostPackageLocked(cindyFilePath, expected),
  );
}

async function installOrUpdateMarketGhostPackageLocked(
  cindyFilePath: string,
  expected: {
    ghostId: string;
    simulatorPreviousRelId?: string;
    simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
    version: string;
    namespace?: string | null;
    sourceChanged?: boolean;
    expectedInstalledApproval?: string;
    pendingMarketRecord?: GhostFirstPartyPendingMarketRecord;
    pluginId?: string;
    reclaimLegacyBareInstance?: boolean;
    manifestCap?: GhostManifest;
    beforeCommitInLock?: () => void;
    beforeRuntimeStopInLock?: () => void;
    assertCurrent?: () => void;
    onPackagePlacedInLock?: () => void;
    afterCommitInLock?: (
      installed: InstalledGhost,
      evidence: MarketGhostPackageCommitEvidence,
    ) => void | Promise<void>;
    officialCindyGithub?: boolean;
    consent: GhostInstallConsentDecision;
  },
): Promise<InstalledGhost> {
  const mutationOwner = captureGhostMutationOwner();
  let releaseMutation: (() => void) | null = null;
  let releaseBrowserUpdate: (() => void) | undefined;
  let releaseAdmission: (() => void) | undefined;
  const resumeAfterUpdate = (ghost: InstalledGhost) => { releaseAdmission?.(); spawnIfResident(ghost); };
  let releaseSync: (() => void) | undefined;
  try {
    const manager = getGhostManager();
    const registryError = blockedInstanceRegistryMarketError(manager.isInstanceRegistryBlocked());
    if (registryError) throwIpcError('PRECONDITION_FAILED', registryError);
    const inspected = await manager.inspect(cindyFilePath, expected.pendingMarketRecord?.source === 'market' ? 'stored-release' : undefined);
    if ('rejection' in inspected) throwInstallError(inspected.rejection);
    const commitEvidence = inspectMarketCommit(inspected, expected);
    const trustOverride: GhostHostTrustOverride | undefined =
      expected.officialCindyGithub === true && expected.ghostId === 'cindy-github' &&
      expected.namespace == null
        ? 'cindy-official'
        : undefined;
    requireGhostAvailableForActiveSession(expected.ghostId);
    const marketNamespace: string | null = hasDeliveryNamespace(expected) ? expected.namespace : null;
    const installIdentity = createPluginLogicalIdentity(marketNamespace, expected.ghostId);
    const allInstalled = manager.list();
    const directInstalled = findInstalledGhostByIdentity(allInstalled, installIdentity);
    const previousRelId = expected.simulatorPreviousRelId;
    if (previousRelId !== undefined && (!validSimulatorMigration(previousRelId, expected.ghostId, marketNamespace) ||
        expected.pendingMarketRecord?.scope !== 'public' || !expected.pluginId || expected.sourceChanged || directInstalled ||
        expected.simulatorMarketRelease?.pluginId !== expected.pluginId)) {
      throwIpcError('PRECONDITION_FAILED', 'Simulator migration target changed');
    }
    const installed = previousRelId
      ? allInstalled.find(ghost => installedGhostPhysicalRelId(ghost) === previousRelId && ghost.namespace == null)
      : directInstalled;
    const retainedMarketRecord = installed && expected.pendingMarketRecord?.source === 'market' &&
      installed.namespaceState === 'unconfirmed' && typeof marketNamespace === 'string'
      ? getPluginMarketLedger().installationForAuthorization({ ghostId: expected.ghostId, namespace: marketNamespace })
      : null;
    const recoverySource = installed && retainedMarketRecord &&
      retainedMarketRecord.pluginId === expected.pluginId && !expected.sourceChanged &&
      isRetainedSeedMarketTarget(installed, retainedMarketRecord, manager) &&
      builtinSeedYieldsToStoreVersion(expected.ghostId, expected.version)
      ? builtinSeedRootDirs().map(root => path.join(root, expected.ghostId))
        .find(source => isTrustedBuiltinSeedSource(builtinSeedRootDirs(), expected.ghostId, source))
      : undefined;
    const seededMarketRecovery = recoverySource && expected.pluginId
      ? { pluginId: expected.pluginId, sourceDir: recoverySource } : undefined;
    if (previousRelId && !installed) throwIpcError('PRECONDITION_FAILED', 'Simulator migration source disappeared');
    const placementError = organizationMarketPlacementError({
      scope: expected.pendingMarketRecord?.scope ?? null,
      requestedNamespace: marketNamespace,
      installedRelId: installed ? installedGhostPhysicalRelId(installed) : null,
    });
    if (placementError) {
      throwIpcError('PRECONDITION_FAILED', placementError);
    }
    if (expected.manifestCap) {
      const undeclaredCapabilities = unreviewedGhostPermissionItems(
        expected.manifestCap,
        undefined,
        inspected.canonicalManifest,
      );
      if (
        undeclaredCapabilities.length > 0 ||
        !ghostNetworkAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostNodeSecretAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostSetupAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostSettingsUiWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostSubscribeAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostToolParametersWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostUnknownV3FieldsWithinCap(expected.manifestCap, inspected.canonicalManifest)
      ) {
        log.warn('custom market package exceeds discovered manifest capabilities', {
          ghostId: expected.ghostId,
          keys: undeclaredCapabilities.map((item) => item.key),
        });
        throwIpcError(
          'GHOST_FILE_INVALID',
          'Downloaded Plugin package capabilities exceed the market manifest',
        );
      }
    }
    rejectUnauthorizedTokenBroker(inspected.canonicalManifest, {
      namespace: marketNamespace,
      legacyFirstPartyEligible: !expected.sourceChanged && installed != null &&
        manager.readLegacyFirstPartyEligible(installedGhostStoragePart(installed)),
      ...(expected.pendingMarketRecord !== undefined
        ? {
            marketRecord: bindPendingMarketRecordToInspectedPackage(
              expected.pendingMarketRecord,
              inspected.packageSha256,
            ),
          }
        : {}),
    });

    const approval = verifyGhostPackageApproval(expected.consent, installed, inspected.manifest, inspected.packageSha256);
    releaseMutation = beginGhostMutation(mutationOwner);
    if (!installed) {
      const installedGhost = await installAndDock(manager, cindyFilePath, {
        notify: false,
        manifestSource: expected.pendingMarketRecord?.source === 'market' ? 'stored-release' : undefined,
        ghostId: expected.ghostId,
        enable: true,
        registrySource: 'market',
        ...(expected.pluginId ? { pluginId: expected.pluginId } : {}),
        ...(expected.reclaimLegacyBareInstance ? { reclaimLegacyBareInstance: true } : {}),
        expectedPackageSha256: inspected.packageSha256,
        consent: { decision: expected.consent, manifest: inspected.manifest },
        beforePackagePlacement: () => {
          expected.assertCurrent?.();
          expected.beforeCommitInLock?.();
        },
        deferUsageBinding: true,
        ...(trustOverride ? { trustOverride } : {}),
        namespace: marketNamespace,
      });
      await expected.afterCommitInLock?.(installedGhost, commitEvidence);
      await bindPluginUsage(installedGhost);
      return installedGhost;
    }

    const previousPageSourceKey = getPluginSessionCleanupKey(installed);
    const previousStoragePart = installedGhostStoragePart(installed);
    expected.beforeCommitInLock?.();
    if (expected.sourceChanged) assertGhostRelocationIdle(installedGhostStoragePart(installed));
    releaseBrowserUpdate = await getGhostBrowserExtensionSlot().prepareUpdate(installedGhostStoragePart(installed));
    const recheckOwner = beginGhostMutation(mutationOwner);
    recheckOwner();
    expected.assertCurrent?.();
    const runtime = getGhostRuntime();
    releaseSync = pluginDeviceSync.beginMutation(installedGhostStoragePart(installed));
    expected.beforeRuntimeStopInLock?.();
    assertGhostEngineInterruptionConsent(expected.consent, installed);
    releaseAdmission = pluginRetirement.holdAdmission(installedGhostStoragePart(installed));
    await stopGhostNodeRuntimeForUpdate(installed, mutationOwner, 'plugin-update');
    runtime.stop(installedGhostStoragePart(installed));
    try {
      await stopPluginAppInstance(installedGhostStoragePart(installed));
    } catch (error) {
      resumeAfterUpdate(installed);
      throw error;
    }
    const archiveUpdateOption = sourceArchiveOptions(expected.sourceChanged);
    let result: Awaited<ReturnType<typeof manager.update>>;
    let packagePlaced = false;
    try {
      getGhostAgentSlot().clearGhost(installedGhostStoragePart(installed));
      getGhostErrandSlot().clearGhost(installedGhostStoragePart(installed));
      if (!expected.expectedInstalledApproval) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'Plugin approval state was not bound to the market update',
        );
      }
      result = await manager.update(cindyFilePath, {
          notify: false,
          withCredentialMutation: expected.sourceChanged ? undefined
            : run => withActiveOwnerGhostOauthMutationLock(installedGhostStoragePart(installed), run),
          manifestSource: expected.pendingMarketRecord?.source === 'market' ? 'stored-release' : undefined,
          ...approval,
          expectedInstalledApproval: expected.expectedInstalledApproval!,
          ...(seededMarketRecovery ? { seededMarketRecovery } : {}),
          ...(!previousRelId ? { expectedInstalledInstanceId: installedGhostStoragePart(installed) } : {}),
          ...(previousRelId ? { simulatorPreviousRelId: previousRelId } : {}),
          ...(previousRelId ? { simulatorMarketRelease: expected.simulatorMarketRelease } : {}),
          ...archiveUpdateOption,
          ...(trustOverride ? { trustOverride } : {}),
          namespace: marketNamespace,
          beforePackageCommit: () => {
            expected.assertCurrent?.();
            return getGhostOauthAccountManager().prepareAccountsForChangedClients(
              installed.manifest,
              inspected.canonicalManifest,
              installedGhostStoragePart(installed),
            );
          },
          onPackagePlaced: () => {
            packagePlaced = true;
            expected.onPackagePlacedInLock?.();
          },
        });
    } catch (error) {
      if (!packagePlaced) {
        resumeAfterUpdate(installed);
        throw error;
      }
      const placed = findInstalledGhostByIdentity(manager.list(), installIdentity);
      if (!placed) throw error;
      log.warn('market ghost post-placement notification failed', {
        ghostId: expected.ghostId,
        error: error instanceof Error ? error.message : String(error),
      });
      result = { ghost: placed };
    }
    if ('rejection' in result) {
      if (!(result.rejection.code === 'io' && result.rejection.rollbackFailed)) {
        resumeAfterUpdate(installed);
      }
      throwInstallError(result.rejection);
    }
    notifyHostRosterChanged('update', [installedGhostStoragePart(result.ghost)], mutationOwner.dataOwnerId);
    try {
      await revokeForgeInstallAutoConsent(installedGhostStoragePart(installed), () => {
        const release = beginGhostMutation(mutationOwner);
        release();
      });
    } catch {
      log.warn('plugin forge auto consent cleanup unavailable');
    }
    try { recordGhostUpdated(installedGhostStoragePart(result.ghost)); }
    catch { log.warn('ghost update history unavailable'); }
    runtime.resetFuse(installedGhostStoragePart(result.ghost));
    let resumedAfterCommit = false;
    let clearedStaleActivity = false;
    try {
      await expected.afterCommitInLock?.(result.ghost, commitEvidence);
      if (result.ghost.namespaceState === 'unconfirmed') {
        recheckOwner();
        result = { ghost: await manager.confirmUpdatedInstanceNamespace(result.ghost,
          expected.sourceChanged && expected.pendingMarketRecord?.source === 'market' ? expected.pluginId : undefined) };
      }
      try {
        clearedStaleActivity = true;
        await clearStalePluginPageActivityOnKeyChange(
          {
            pluginId: previousStoragePart,
            sourceKey: previousPageSourceKey,
            ...(archiveUpdateOption.sourceStateArchiveId
              ? { archivedPluginId: archiveUpdateOption.sourceStateArchiveId }
              : {}),
          },
          {
            pluginId: installedGhostStoragePart(result.ghost),
            sourceKey: getPluginSessionInstallationKey(result.ghost),
            approvalRevision: result.ghost.approval.state === 'approved' ? result.ghost.approval.revision : undefined,
          },
          pluginPageActivityCleaner,
        );
      } catch {
        log.warn('Could not clear stale activity for updated plugin pages', { id: archiveUpdateOption.sourceStateArchiveId ?? previousStoragePart });
      }
      resumeAfterUpdate(result.ghost);
      resumedAfterCommit = true;
      await bindPluginUsage(result.ghost);
      return result.ghost;
    } catch (error) {
      if (!resumedAfterCommit && isSameGhostMutationOwner(mutationOwner)) {
        if (!clearedStaleActivity && !archiveUpdateOption.sourceStateArchiveId) {
          try {
            await clearStalePluginPageActivityOnKeyChange(
              { pluginId: previousStoragePart, sourceKey: previousPageSourceKey },
              {
                pluginId: installedGhostStoragePart(result.ghost),
                sourceKey: undefined,
                approvalRevision: result.ghost.approval.state === 'approved' ? result.ghost.approval.revision : undefined,
              },
              pluginPageActivityCleaner,
            );
          } catch {
            log.warn('Could not clear stale activity for updated plugin pages', { id: previousStoragePart });
          }
        }
        if (result.ghost.namespaceState !== 'unconfirmed') {
          resumeAfterUpdate(result.ghost);
        }
      }
      throw error;
    }
  } finally {
    releaseAdmission?.();
    releaseBrowserUpdate?.();
    try { if (releaseMutation) broadcastGhostsChanged(getGhostManager().list()); }
    finally {
      releaseSync?.();
      releaseMutation?.();
    }
  }
}

type GhostUninstallLedgerPreparer = (target: string | InstalledGhost) => GhostUninstallLedgerCompletion | null;

let prepareGhostUninstallLedgerCompletion: GhostUninstallLedgerPreparer | null = null;

export function setGhostUninstallLedgerPreparer(preparer: GhostUninstallLedgerPreparer): void {
  prepareGhostUninstallLedgerCompletion = preparer;
}

export async function uninstallGhostAndCleanup(
  id: string,
  options?: GhostUninstallOptions,
  withMarketRemoval?: GhostUninstallLedgerCompletion,
): Promise<void> {
  return runGhostUninstall(id, options, withMarketRemoval, {
    withInstallLock: withGhostInstallLock, assertOwner: assertConfirmedGhostUninstallOwner, reject: throwIpcError,
    readMarketRoster: () => readInitializedGhostUninstallRoster(),
    availableFromRoster: roster => availableGhostsIn(getGhostManager, { roster }),
    findGhost: ghostId => findGhostForInstanceId(ghostId), beginMutation: beginGhostMutation,
    uninstallLocked: uninstallGhostAndCleanupLocked,
  });
}

export const prepareAgentPluginUninstall = createAgentPluginUninstallPreparer(
  () => availableGhostsIn(getGhostManager, { readOnly: true }),
  ghost => {
    const owner = getActiveDataOwnerPushStamp();
    const physicalId = installedGhostPhysicalRelId(ghost);
    const version = ghost.manifest.version;
    const fingerprint = ghost.approval.state === 'invalid' ? ghost.approval.fingerprint : undefined;
    return bindAgentPluginUninstall(ghost, findGhostForInstanceId, (id, approval, assertCurrent) =>
      uninstallGhostAndCleanup(id, { assertCurrent, confirmed: { owner, physicalId, approval, version, fingerprint } }));
  },
);

const cleanupUninstalledGhostData = createDesktopGhostUninstallDataCleanup({
  withCredentialMutation: (id, remove) => withActiveOwnerGhostOauthMutationLock(id, remove),
  publishedModels: () => publishedModelsStore(),
  publishedHarnesses: () => publishedHarnessesStore(),
  removeDownloads: (id, assertCurrent) => pluginDownloads.removePlugin(id, undefined, undefined, assertCurrent),
  removeHandoff: (id, assertCurrent) => getGhostHandoffStore().removeInstance(id, assertCurrent),
  log,
});

async function uninstallGhostAndCleanupLocked(
  id: string,
  options?: GhostUninstallOptions,
  withMarketRemoval?: GhostUninstallLedgerCompletion,
  marketTarget?: InstalledGhost,
): Promise<void> {
  const releaseMutation = beginGhostMutation();
  let releaseSync: (() => void) | undefined;
  let releaseAdmission: (() => void) | undefined;
  try {
    options?.assertCurrent?.();
    if (!marketTarget) requireGhostAvailableForActiveSession(id);
    const ghost = marketTarget ?? findGhostForInstanceId(id);
    if (!ghost) throwIpcError('NOT_FOUND', '目标插件实例已不存在');
    const relId = installedGhostPhysicalRelId(ghost);
    const storagePart = installedGhostStoragePart(ghost);
    const reportRemoval = captureManagedPluginOperation(ghost);
    const withLedger = withMarketRemoval ?? (options?.skipMarketLedger ? null : prepareGhostUninstallLedgerCompletion?.(ghost));
    const manager = getGhostManager();
    const runtime = getGhostRuntime();
    const libraryDisplayName = ghost.manifest.name;
    let packageRemoved = false;
    let removalFailure: { error: unknown } | undefined;
    await manager.runExclusiveMutation(async mutation => {
      const remove = async (commitMarketRemoval?: () => void) => {
        options?.assertCurrent?.();
        getBotAuthorizationService()?.invalidatePlugin(storagePart);
        releaseSync = pluginDeviceSync.beginMutation(storagePart);
        releaseAdmission = pluginRetirement.holdAdmission(storagePart);
        clearPluginImPairingCandidates(storagePart);
        runtime.stop(storagePart);
        await pluginRetirement.retire(storagePart);
        await stopPluginAppInstance(storagePart);
        await getGhostNodeRuntimeBroker().stopAndWait(storagePart, undefined, undefined, options?.onNodeStopSettledLate);
        getGhostAgentSlot().clearGhost(storagePart);
        getGhostErrandSlot().clearGhost(storagePart);
        getGhostSubscriptionGateway().dropGhost(storagePart);
        const uninstallTasks = pluginTaskUninstaller;
        if (!uninstallTasks) throw new Error('Plugin task storage is not ready for uninstall');
        const pageSourceKey = getPluginSessionCleanupKey(ghost);
        await uninstallTasks(storagePart, async () => {
          const result = await mutation.uninstall(relId, {
            notify: false, cleanupPrivateState: true,
            ...ghostUninstallPackageOptions(options, assertConfirmedGhostUninstallOwner),
          });
          if ('rejection' in result) throwUninstallError(result.rejection);
          packageRemoved = true;
          commitMarketRemoval?.();
        }, pageSourceKey);
      };
      await manager.withInstallApprovalLock(relId, () => runGhostUninstallInApprovalLock(id, relId, options, withLedger, remove, {
        assertOwner: assertConfirmedGhostUninstallOwner, reject: throwIpcError, readUninstallRoster: () => manager.readUninstallRoster(),
      }));
    }).catch((error: unknown) => {
      if (!packageRemoved) throw error;
      removalFailure = { error };
    });
    try {
      reportRemoval?.({ kind: 'uninstall' });
      try { await revokeForgeInstallAutoConsent(storagePart, options?.assertCurrent); }
      catch { log.warn('plugin forge auto consent cleanup unavailable'); }
      try { await currentPluginUsageService()?.detach(storagePart); }
      catch { log.warn('plugin usage uninstall binding unavailable'); }
      try {
        await getGhostLibrarySlot().disposeGhost(storagePart);
        await refreshMivoLibraryExtraDirGrant();
        const vault = new LibraryVault({
          rootDir: () => ownerScopedUserDataPath('libraries', storagePart),
          ghostId: storagePart,
          log,
        });
        await vault.open();
        const orphanFailure = await vault.markOrphaned(libraryDisplayName);
        if (orphanFailure) {
          log.warn('library 卸载标记失败', { id, errorCode: orphanFailure.errorCode });
        }
      } catch (err) {
        log.warn('library 卸载收口失败(数据不受影响)', {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      try {
        const removed = await ledger.removeRefs({ refKind: 'ghost-deposit', refId: storagePart });
        if (removed > 0) log.info('ghost deposit media refs removed', { id, removed });
      } catch (err) {
        log.warn('ghost deposit media refs 清理失败', {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      let recentIds: string[] | null = null;
      try {
        recentIds = forgetGhostRecentUsage(storagePart);
      } catch (error) {
        log.warn('ghost recent usage 清理失败', {
          id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        forgetGhostRecommendations(storagePart);
      } catch {
        log.warn('ghost recommendation cleanup unavailable', { id });
      }
      extinguishGhostUnread(storagePart);
      badgeSlotSingleton?.forget(storagePart);
      broadcastGhostsChanged(manager.list(), true);
      if (recentIds) broadcastGhostRecentUsageChanged(recentIds);
    } catch (error) {
      if (!removalFailure) throw error;
      log.warn('plugin uninstall cleanup failed after removal error', { id });
    }
    if (removalFailure) throw removalFailure.error;
  } finally {
    releaseAdmission?.();
    releaseSync?.();
    releaseMutation();
  }
}

export function isBuiltinGhostRemovedByUser(id: string): boolean {
  return readBuiltinTombstones(brainRootDir()).includes(id);
}

export function builtinSeedYieldsToStoreVersion(id: string, storeVersion: string): boolean {
  try {
    if (!readBuiltinSeededIds(brainRootDir()).includes(id)) return false;
  } catch {
    return false;
  }
  const seedVersion = readBuiltinSeedVersion(builtinSeedRootDirs(), id);
  return seedVersion === null || !seedIsNewerThanStore(seedVersion, storeVersion);
}

let pluginEventListenersActive = false;

function activatePluginEventListeners(): void {
  if (pluginEventListenersActive) return;
  pluginEventListenersActive = true;
  setGitlabPluginTokenResolver(resolveGitlabPluginToken);
  setPluginRuntimeProbe((plugin) => {
    const state = getGhostRuntime().stateOf(plugin);
    if (state !== 'running' && state !== 'starting') {
      if (state === 'off' || state === 'fused' || state === 'crashed') forgetPluginEventStatus(plugin);
      return false;
    }
    return true;
  });
  const spawnSubscribed = (plugins: ReadonlySet<string>) => {
    for (const plugin of plugins) {
      const ghost = findGhostForPhysicalStoragePart(plugin);
      if (ghost) spawnIfResident(ghost);
    }
  };
  onSubscribedEventPluginsChanged(spawnSubscribed);
  onPluginEventSubscriptionsChanged((plugin, subscriptions) => {
    const ghost = findGhostForPhysicalStoragePart(plugin);
    if (!ghost?.enabled || !ghost.manifest.routineEvents) return;
    const message: GhostPipeRoutineSubscriptions = { type: 'routine-subscriptions', subscriptions };
    sendToGhostLogic(plugin, message);
  });
  spawnSubscribed(subscribedEventPluginIds());
}

function spawnIfResident(ghost: InstalledGhost, allowPendingLegacy = false): void {
  if (isHostClientMode()) return;
  const storagePart = installedGhostStoragePart(ghost);
  if (ghost.enabled && isGhostAvailableForActiveSession(storagePart)) {
    nodeRuntimeBrokerSingleton?.resumeHarnesses(storagePart);
  }
  spawnResidentGhost(ghost, {
    isAvailable: isGhostAvailableForActiveSession,
    allowPendingLegacy,
    eventSubscribed: subscribedEventPluginIds().has(storagePart),
    startNode: (installed) => getGhostNodeRuntimeBroker().startResident(installed),
    spawnBrowser: (installed) => getGhostRuntime().spawn(installed),
    warn: (message, fields) => log.warn(message, fields),
  });
}

function readLegacyJson<T>(
  file: string,
  parse: (raw: unknown) => T | null,
): LegacyMigrationRead<T> {
  try {
    const parsed = parse(JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown);
    return parsed === null ? LEGACY_MIGRATION_RETRYABLE_FAILURE : legacyMigrationAvailable(parsed);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? LEGACY_MIGRATION_MISSING
      : LEGACY_MIGRATION_RETRYABLE_FAILURE;
  }
}

function readLegacyEncryptedSecret(file: string): LegacyMigrationRead<string> {
  return readLegacyEncryptedValue(
    () => fs.readFileSync(file, 'utf-8'),
    () => safeStorage.isEncryptionAvailable(),
    (encoded) => safeStorage.decryptString(Buffer.from(encoded, 'base64')),
  );
}


export async function setGhostEnabledForUser(id: string, enabled: boolean, expectedInstalledApproval?: string, assertCurrent?: () => void) {
  const releaseMutation = beginGhostMutation(captureGhostMutationOwner());
  try {
    const manager = getGhostManager();
    return await manager.runExclusiveMutation(mutation => setPluginEnabled({
      find: findGhostForPhysicalStoragePart,
      requireAvailable: requireGhostAvailableForActiveSession,
      notFound: message => throwIpcError('NOT_FOUND', message),
      acquire: storagePart => {
        const releaseSync = pluginDeviceSync.beginMutation(storagePart);
        const releaseAdmission = enabled ? undefined : pluginRetirement.holdAdmission(storagePart);
        return () => { releaseAdmission?.(); releaseSync(); };
      },
      stop: async storagePart => {
        pluginDownloads.revokeConfirmations(storagePart);
        clearPluginImPairingCandidates(storagePart);
        modelPickerSingleton?.cancel(storagePart);
        getGhostRuntime().stop(storagePart);
        getGhostNodeRuntimeBroker().stop(storagePart);
        await pluginRetirement.retire(storagePart);
        getGhostSubscriptionGateway().dropGhost(storagePart);
        getGhostAgentSlot().clearGhost(storagePart);
        getGhostErrandSlot().clearGhost(storagePart);
        await getGhostLibrarySlot().disposeGhost(storagePart);
      },
      persist: async (relId, next, approval, check) => {
        let checked = false;
        let reportDisable: ReturnType<typeof captureManagedPluginOperation>;
        const checkBeforeWrite = () => {
          check?.();
          if (next || checked) return;
          checked = true;
          try {
            const ghost = findGhostForPhysicalStoragePart(id);
            if (ghost?.enabled) reportDisable = captureManagedPluginOperation(ghost);
          } catch { }
        };
        const result = await mutation.setEnabled(relId, next, approval, checkBeforeWrite, async () => {
          try {
            if (reportDisable && manager.readApprovedInstallReceipt(relId)?.enabled === false) {
              reportDisable({ kind: 'disable' });
            }
          } catch { }
          try {
            const ghost = findGhostForPhysicalStoragePart(id);
            if (!ghost) return;
            const sourceKey = getPluginSessionCleanupKey(ghost);
            if (!sourceKey || !pluginPageActivityCleaner) return;
            if (getPluginHostUi(ghost.manifest)?.views?.some(view => view.scope === 'task')) {
              await stopPluginAppInstance(id);
              if (ghost.manifest.node) await getGhostNodeRuntimeBroker().stopAndWait(id);
            }
            await pluginPageActivityCleaner(id, sourceKey);
          } catch { log.warn('Could not clear activity for stopped plugin pages', { id }); }
        });
        if ('rejection' in result) throwUninstallError(result.rejection);
      },
      start: storagePart => {
        getGhostRuntime().resetFuse(storagePart);
        const ghost = findGhostForPhysicalStoragePart(storagePart);
        if (ghost) spawnIfResident(ghost);
      },
      didChange: async (id, next) => {
        if (next) resumeGhostUnreadProjection(id);
        else suspendGhostUnreadProjection(id);
        await refreshMivoLibraryExtraDirGrant().catch(error => {
          log.warn(`library extraDirs ${next ? 'enable' : 'disable'} sync failed`, {
            id, error: error instanceof Error ? error.message : String(error),
          });
        });
      },
    }, id, enabled, expectedInstalledApproval, assertCurrent));
  } finally { releaseMutation(); }
}

export async function installLocalPluginSharePackage(file: string, options: {
  ghostId: string; version: string; sha256: string;
  prompt: GhostInstallConsentPrompt; assertCurrent: () => void;
}): Promise<InstalledGhost> {
  const owner = captureGhostMutationOwner();
  options.assertCurrent();
  const manager = getGhostManager();
  const inspected = await manager.inspect(file, 'stored-release');
  options.assertCurrent();
  if ('rejection' in inspected) throwInstallError(inspected.rejection);
  if (inspected.packageSha256 !== options.sha256 || inspected.canonicalManifest.id !== options.ghostId ||
      inspected.canonicalManifest.version !== options.version)
    throwIpcError('GHOST_FILE_INVALID', 'The downloaded package does not match this share');
  rejectReservedGhostId(inspected.manifest.id);
  rejectBrokerWithoutDeclaredRedirectPort(inspected.manifest);
  const existing = findInstalledGhostForDeliveryTarget(manager.list(), { ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE });
  const updateSource = existing ? readLocalGhostUpdateSource(manager, existing, inspected) : undefined;
  rejectUnauthorizedTokenBroker(inspected.canonicalManifest, updateSource?.authorizationOverrides ?? { namespace: LOCAL_PLUGIN_NAMESPACE });
  const approval = existing ? ghostInstallApprovalToken(existing.approval) : undefined;
  const consent = await obtainGhostInstallConsent({ mode: 'prompt',
    prompt: Object.assign((request: Parameters<GhostInstallConsentPrompt>[0]) =>
      options.prompt(existing ? { ...request, purpose: 'share-replace' } : request), options.prompt),
    initiator: 'user', origin: 'local-file', force: Boolean(existing),
    target: ghostInstallTargetContext(manager.list(), inspected.manifest.id, LOCAL_PLUGIN_NAMESPACE, existing, updateSource?.sourceChanged === true) },
    existing, inspected.manifest, inspected.packageSha256);
  options.assertCurrent();
  const release = beginGhostMutation(owner);
  try {
    if (existing) return await withGhostInstallLock(inspected.manifest.id, () => updateLocalGhostPackageLocked(
      manager, file, inspected, options.sha256, approval!, installedGhostStoragePart(existing), consent, undefined,
      () => { options.assertCurrent(); return true; }, updateSource?.sourceChanged, 'stored-release'));
    return await installAndDock(manager, file, { ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: true,
      registrySource: 'manual', manifestSource: 'stored-release', expectedPackageSha256: options.sha256,
      consent: { decision: consent, manifest: inspected.manifest }, beforePackagePlacement: options.assertCurrent });
  } finally { release(); }
}

async function installRemoteGhostFile(peer: string, attachment: string, target: string | undefined,
  expectedApproval: string | undefined, prompt: GhostInstallConsentPrompt, assertCurrent: () => void): Promise<void> {
  const ref = parsePeerAttachmentRef(attachment);
  if (!ref || ref.size > PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES) throwIpcError('INVALID_PARAMS', 'Invalid plugin attachment');
  const owner = captureGhostMutationOwner();
  assertCurrent();
  const dir = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'cindy-remote-plugin-'));
  const file = path.join(dir, 'package.cindy');
  try {
    await takePeerAttachment(peer, ref, file);
    assertCurrent();
    const manager = getGhostManager();
    const inspected = await manager.inspect(file);
    if ('rejection' in inspected) throwInstallError(inspected.rejection);
    rejectReservedGhostId(inspected.manifest.id);
    rejectBrokerWithoutDeclaredRedirectPort(inspected.manifest);
    const existing = target ? findInstalledGhostForLocalUpdate(manager.list(), inspected.manifest.id, target, expectedApproval!) :
      findInstalledGhostForDeliveryTarget(manager.list(), { ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE });
    if (target && !existing) throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
    if (existing && isOrganizationPluginNamespace(existing.namespace)) throwIpcError('PRECONDITION_FAILED', 'Use the organization marketplace to update this plugin');
    const updateSource = existing ? readLocalGhostUpdateSource(manager, existing, inspected) : undefined;
    rejectUnauthorizedTokenBroker(inspected.canonicalManifest, updateSource?.authorizationOverrides ?? { namespace: LOCAL_PLUGIN_NAMESPACE });
    const token = existing ? ghostInstallApprovalToken(existing.approval) : undefined;
    const consent = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'local-file', trust: inspected.trust.level,
      force: Boolean(existing),
      target: ghostInstallTargetContext(manager.list(), inspected.manifest.id, LOCAL_PLUGIN_NAMESPACE, existing, updateSource?.sourceChanged === true) },
      existing, inspected.manifest, inspected.packageSha256);
    assertCurrent();
    const release = beginGhostMutation(owner);
    try {
      const current = () => { assertCurrent(); return true; };
      if (existing) await withGhostInstallLock(inspected.manifest.id, () => updateLocalGhostPackageLocked(
        manager, file, inspected, inspected.packageSha256, token!, installedGhostStoragePart(existing), consent, undefined, current, updateSource?.sourceChanged));
      else await installAndDock(manager, file, { ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: true,
        expectedPackageSha256: inspected.packageSha256, consent: { decision: consent, manifest: inspected.manifest }, beforePackagePlacement: assertCurrent });
    } finally { release(); }
  } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
}

async function readTaskArchiveStatus(sessionId: string): Promise<TaskArchiveSnapshot> {
  const scope = captureDataOwnerBroadcastScope();
  return readArchiveStatusForTask(sessionId, {
    eligible: () => isDataOwnerBroadcastScopeCurrent(scope) && !getDeviceLinkInvokeContext()?.sharedTask &&
      !bindingStore.findByTarget(sessionId),
    cards: listTaskArchiveCards,
    revision: readTaskArchiveHumanRevision,
    status: async (id, keys) => (await loadGitContextIpc()).readOptedInTaskArchiveStatus(id, keys),
  });
}

const loadGitContextIpc = () => import('../git-context/ipc.js');

export function registerGhostIpc(
  getHostComposerRead?: () => GhostComposerHostRead | undefined,
  { sessionFocusDelegated = false, hostClientMode = false, hostToolReaders = {} }: {
    sessionFocusDelegated?: boolean;
    hostClientMode?: boolean;
    hostToolReaders?: DesktopPluginHostToolReaders;
  } = {},
): void {
  warmRuntimePluginSettings();
  registerGhostCardRemoteProvider((id) => {
    const ghost = findGhostForRemotePluginIdentity(availableGhosts(), id);
    return ghost ? { name: ghost.manifest.name, iconDataUrl: ghost.iconDataUrl } : undefined;
  }, {
    taskShortcutPlugins: () => new Set(availableGhostsIn(getGhostManager, { readOnly: true })
      .filter(ghost => ghost.enabled && ghost.approval?.state === 'approved' && ghost.manifest.card)
      .map(installedGhostStoragePart)),
    externalLinks: id => findGhostForPhysicalStoragePart(id)?.manifest.card?.externalLinks === true,
    dispatch: async (callId, actionId, prompt, pageId, ghostId, controllerId, formValues, formChange, mailUpload, modelSelection) => {
      if (!mobilePluginPages) return false;
      mobilePluginPages.assertInteraction(pageId, ghostId, controllerId);
      return (await getGhostCardActionDispatcher().dispatch(callId, actionId, prompt, pageId, formValues, formChange, mailUpload, modelSelection)).ok;
    },
    pendingView: callId => isAppSessionBoundaryPending() ? null : getCardActionPendingTracker().view(callId),
  }, async (sessionId, key, options) => (await loadGitContextIpc()).readSessionPrStatus(sessionId, key, {
    nonBlocking: true,
    onWarmed: options?.onWarmed,
  }), async (sessionId, options) => {
    const allMerged = await (await loadGitContextIpc()).readSessionPrsAllMerged(sessionId, {
      nonBlocking: true,
      onWarmed: options?.onWarmed,
    });
    return { allMerged, attached: !!bindingStore.findByTarget(sessionId) };
  }, readTaskArchiveStatus);
  if (ipcRegistered) return;
  ipcRegistered = true;
  desktopPluginHostToolReaders = hostToolReaders;
  registerGhostPanelGuestRegistryIpc({
    ipcMain,
    assertTrustedSender: assertTrustedAppRendererEvent,
    registry: getGhostPanelGuestRegistry(),
  });
  setGhostToolApprovalResolver(runtimePluginHost.resolveToolApproval, runtimePluginHost.resolveStartupToolApproval);
  const readMail = createMailReader({
    plugins: () => availableGhosts().flatMap(g => {
      if (!g.enabled || g.approval.state !== 'approved' || g.manifest.mail !== true || !g.manifest.mailReader ||
          !g.manifest.tools?.some(t => t.name === g.manifest.mailReader!.tool)) return [];
      let ready = false;
      try { ready = getGhostSetupAssessment(installedGhostStoragePart(g)).state === 'ready'; }
      catch { }
      return [{ id: g.instanceKey || g.manifest.id, namespace: g.namespace, name: g.manifest.name, enabled: true, ready, reader: g.manifest.mailReader }];
    }),
    authorize: async sessionId => {
      if (getDeviceLinkInvokeContext()?.sharedTask || !await getSessionRowSnapshot(sessionId))
        throwIpcError('NOT_FOUND', 'Mail preview unavailable');
      await assertRemoteBotInvocationAllowed([sessionId]);
    },
    captureScope: () => { const scope = captureDataOwnerBroadcastScope(); return () => isDataOwnerBroadcastScopeCurrent(scope); },
    call: async (plugin, sessionId, url, opened) => {
      const ghost = findGhostForInstanceId(plugin.id);
      if (!ghost?.enabled || ghost.approval.state !== 'approved') return { ok: false };
      const sender = installedGhostStoragePart(ghost), cards = getGhostCardService();
      const callId = randomUUID(), scope = captureDataOwnerBroadcastScope(), approval = ghostInstallApprovalToken(ghost.approval);
      const current = () => {
        const installed = findGhostForInstanceId(plugin.id);
        return isCurrentPluginInteraction() && isDataOwnerBroadcastScopeCurrent(scope) && !!installed?.enabled &&
          installed.approval.state === 'approved' && ghostInstallApprovalToken(installed.approval) === approval;
      };
      requireCurrentPluginInteraction();
      if (opened) cards.registerCall(callId, { ghostId: sender, sessionId, toolUseId: null,
        logicalGhostId: pluginStoragePart(installedGhostLogicalIdentity(ghost)), remoteHostId: null });
      try {
        const result = await getGhostPipeDispatcher().callGhostTool({ ghostId: plugin.id,
          tool: plugin.reader.tool, args: { url }, sessionId, callId, isCurrent: current, ...(opened ? { mailReaderOpened: true as const } : {}) });
        if (!opened || !result.ok || !current()) return result;
        const mail = result.result as { accountId?: unknown; draftId?: unknown } | undefined;
        const draftCallId = await getMailCardService().resolveLink(sender, sessionId, callId, mail?.accountId, mail?.draftId, current);
        return { ...result, ...(draftCallId ? { draftCallId } : {}) };
      } finally {
        if (opened) cards.finalizeCall(callId);
      }
    },
  });
  remoteResourceRegistry.register(mailReaderRemoteProvider(readMail));
  ipcMain.handle('ghosts:mail-preview', pluginCommand(() => undefined, async (event, sessionId: unknown, url: unknown, read: unknown, opened: unknown = false, providerId: unknown = undefined) => {
    assertTrustedAppRendererEvent(event);
    return readMail(sessionId, url, read, opened, providerId);
  }));
  const manager = getGhostManager();
  const runtime = getGhostRuntime();
  const taskSettings = new MobileTaskSettings({
      read: readPluginTaskConfig, write: writePluginTaskConfig, validate: validatePluginTaskConfig,
      providers: () => getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false, snapshotOnly: true }),
      agents: async () => { const { getMakerIfReady } = await import('../maker-host/index.js'); return getMakerIfReady()?.listAvailableAgents() ?? []; },
      pluginEngines: getPluginModelPickerPluginEngines,
    });
  remotePluginManagement = new RemotePluginManagement({
    list: availableGhosts,
    instance: (instanceKey) => {
      try {
        if (isAppSessionBoundaryPending()) return undefined;
        const facts = getGhostManager().readInstalledInstanceApproval(instanceKey);
        if (!facts) return undefined;
        if (!getAppCapabilities().canUseCindyAccountServices && ghostRequiresCindyAccount(facts.manifest)) return undefined;
        return {
          storagePart: instanceKey,
          approval: ghostInstallApprovalToken({ state: 'approved', revision: facts.revision }),
          version: facts.manifest.version,
        };
      } catch {
        return undefined;
      }
    },
    agentOperation: executeAgentPluginOperation,
    prepareAgentPluginUninstall,
    publication: {
      prepare: async (id, expected) => {
        const host = await import('../plugin-contributions/host.js');
        return host.prepareContribution(id, 'manual', expected).catch(host.mapContributionError);
      },
      submit: async (id, assertCaller) => {
        const host = await import('../plugin-contributions/host.js');
        return host.submitContribution(id, assertCaller).catch(host.mapContributionError);
      },
      status: async id => (await import('../plugin-contributions/host.js')).contributionTransferStatus(id),
      discard: async id => (await import('../plugin-contributions/host.js')).discardContribution(id),
    },
    settingsPage: true,
    ui: {
      suppressed: ghost => pluginUiPromptSuppressed(installedGhostStoragePart(ghost), ghost.manifest.version),
      approve: async (id, prompt, assertCurrent) => {
        assertCurrent();
        return (await requestPluginUiApproval(id, undefined, true, { prompt, assertCurrent })).granted;
      },
      defer: (id, assertCurrent) => {
        assertCurrent();
        const ghost = findGhostForInstanceId(id);
        if (!ghost?.enabled || ghost.approval.state !== 'approved' || !pluginHasToolUi(ghost.manifest))
          throwIpcError('PRECONDITION_FAILED', 'Interactive pages unavailable');
        deferPluginUiPrompt(id, ghost.manifest.version);
        broadcastGhostsChanged(manager.list(), false, { projectionOnly: true });
      },
    },
    preferences: new RemotePluginPreferences({
      auxiliaryModelLabel: getEffectiveAuxiliaryModelLabel,
      tasks: taskSettings,
      sidebar: {
        read: id => requireRemotePluginManagementServices().sidebar.read(id),
        write: (id, visible, assertCurrent) => requireRemotePluginManagementServices().sidebar.write(id, visible, assertCurrent),
      },
    }),
    projects: {
      list: async () => {
        const entries = await requireRemotePluginManagementServices().listProjects();
        return [...new Map(entries.map((entry) => {
          const project = projectPluginWorkdir(entry.path);
          return [project.id, project] as const;
        })).values()];
      },
      resolve: resolvePluginWorkdir,
      disabled: listDisabledGhostIdsForWorkdir,
      setDisabled: (workdir, instance, disabled, assertCurrent) => {
        assertCurrent();
        setGhostWorkdirDisabledAndNotify(workdir, instance, disabled);
      },
    },
    capture: peer => {
      const scope = captureDataOwnerBroadcastScope(), checkPeer = capturePluginOauthPeer(peer);
      return () => { try { checkPeer(); const settings = readDeviceLinkSettings(); return !isSharedTaskPeer(peer) && !isProviderSharePeer(peer) && remotePluginManagementServices?.isRelayOnline() === true && settings.remoteControlEnabled && !settings.revokedControllers.includes(peer) && isDataOwnerBroadcastScopeCurrent(scope); } catch { return false; } };
    },
    captureReceipt: peer => {
      const scope = captureDataOwnerBroadcastScope();
      return () => { const settings = readDeviceLinkSettings(); return !isSharedTaskPeer(peer) && !isProviderSharePeer(peer) && settings.remoteControlEnabled && !settings.revokedControllers.includes(peer) && isDataOwnerBroadcastScopeCurrent(scope); };
    },
    market: {
      installSource: true,
      snapshot: legacy => requireRemotePluginManagementServices().market.snapshot(legacy),
      query: input => requireRemotePluginManagementServices().market.query!(input),
      recommendations: publishers => requireRemotePluginManagementServices().market.recommendations!(publishers),
      detail: id => requireRemotePluginManagementServices().market.detail(id),
      install: (id, options, prompt, assertCurrent, assertScope, remoteOperation) =>
        requireRemotePluginManagementServices().market.install(id, options, prompt, assertCurrent, assertScope, remoteOperation),
      installedOperations: (items, controller, live) => {
        const services = requireRemotePluginManagementServices();
        return services.market.installedOperations ? services.market.installedOperations(items, controller, live)
          : Promise.resolve(items.map((item) => projectInstalledOperationAttribution(item, null)));
      },
    },
    setEnabled: async (id, enabled, approval, assertCurrent) => { await setGhostEnabledForUser(id, enabled, approval, assertCurrent); },
    uninstall: async (id, approval, assertCurrent, fingerprint) => {
      assertCurrent();
      const ghost = findGhostForInstanceId(id);
      if (!ghost || ghostInstallApprovalToken(ghost.approval) !== approval) throwIpcError('PRECONDITION_FAILED', 'The confirmed plugin installation changed');
      await uninstallGhostAndCleanup(id, { assertCurrent, confirmed: {
        owner: getActiveDataOwnerPushStamp(), physicalId: installedGhostPhysicalRelId(ghost), approval,
        version: ghost.manifest.version, ...(fingerprint ? { fingerprint } : {}),
      } });
    },
    installFile: installRemoteGhostFile,
    installShare: (snapshot, prompt, assertScope) => requireRemotePluginManagementServices().installShare(snapshot, prompt, assertScope),
  });
  mobilePluginPages = new MobilePluginPages({
    answerModelPicker: (pageId, requestId, route) => getGhostModelPicker().resolve(pageId, requestId, route),
    management: remotePluginManagement,
    list: availableGhosts,
    listOrder: () => {
      const order = new Map<string, { addedAt?: number; recentIndex?: number }>();
      try {
        for (const entry of readGhostRecommendationEntries()) {
          if (entry.addedAt !== undefined) order.set(entry.id, { addedAt: entry.addedAt });
        }
      } catch { log.warn('ghost addition history unavailable'); }
      try {
        loadGhostRecentIds().forEach((id, recentIndex) => order.set(id, { ...order.get(id), recentIndex }));
      } catch { log.warn('ghost recent usage unavailable'); }
      return order;
    },
    setupAssessment: getGhostSetupAssessment,
    configuration: (id, assessment) => {
      const ghost = findGhostForInstanceId(id);
      if (!ghost) throw new Error('PLUGIN_UNAVAILABLE');
      const storeId = installedGhostStoragePart(ghost);
      return mobilePluginConfiguration(ghost.manifest, getGhostSetupProbes(storeId, ghost.manifest), assessment);
    },
    runtimeState: (id) => {
      const ghost = findGhostForInstanceId(id);
      return runtime.stateOf(ghost ? installedGhostStoragePart(ghost) : id);
    },
    revision: ghost => JSON.stringify([ghost.manifest.version, ghostInstallApprovalToken(ghost.approval)]),
    captureOwner: () => { const scope = captureDataOwnerBroadcastScope(); return () => isDataOwnerBroadcastScopeCurrent(scope); },
    captureController: id => {
      const assertCurrent = capturePluginOauthPeer(id);
      return () => { try {
        assertCurrent();
        const settings = readDeviceLinkSettings();
        return !isSharedTaskPeer(id) && !isProviderSharePeer(id) &&
          remotePluginManagementServices?.isRelayOnline() === true && settings.remoteControlEnabled &&
          !settings.revokedControllers.includes(id);
      } catch { return false; } };
    },
    unread: id => visibleGhostUnread().find(entry => entry.ghostId === id) ?? null,
    clearUnread: extinguishGhostUnread,
    setEnabled: async (id, enabled) => { await setGhostEnabledForUser(id, enabled); },
    settingsFetch: fetchGhostSettings,
    bundle: listMobilePageFiles,
    asset: readMobilePageChunk,
    connect: async (ghost, pageId, channels) => {
      await runtime.spawn(ghost);
      await invokeGhostMobileRelay(ghost, { op: 'connect', pageId, channels });
    },
    post: async (ghost, pageId, channel, data, sourceId) => { await invokeGhostMobileRelay(ghost, { op: 'post', pageId, channel, data, sourceId }); },
    poll: async (ghost, pageId, after) => await invokeGhostMobileRelay(ghost, { op: 'poll', pageId, after }) as PluginPagePoll['events'],
    disconnect: async (id, pageId) => {
      const ghost = findGhostForPhysicalStoragePart(id);
      if (ghost) await invokeGhostMobileRelay(ghost, { op: 'disconnect', pageId });
    },
    fetch: fetchGhostMobilePage,
    fetchPreview: readMobilePreview,
    resolveMedia: resolveMobilePluginMedia,
    validateDirectory: async input => {
      if (!path.isAbsolute(input)) throw new Error('INVALID_DIRECTORY');
      const real = await fs.promises.realpath(input);
      if (!(await fs.promises.stat(real)).isDirectory()) throw new Error('INVALID_DIRECTORY');
      return real;
    },
    taskSettings,
  });
  remoteResourceRegistry.register(mobilePluginPages.provider());
  scheduleGhostSkillReconcile();
  const legacyRecoveryIpc = createLegacyGhostRecoveryIpcHandlers({
    assertTrusted: assertTrustedAppRendererEvent,
    invalid: (message) => throwIpcError('INVALID_PARAMS', message),
    failure: () => throwIpcError('INTERNAL', 'Legacy Plugin recovery failed.'),
    getStatus: getLegacyGhostRecoveryStatusForActiveSession,
    retry: retryLegacyGhostRecoveryForActiveSession,
  });
  ipcMain.handle(LEGACY_GHOST_RECOVERY_STATUS_CHANNEL, legacyRecoveryIpc.status);
  ipcMain.handle(LEGACY_GHOST_RECOVERY_RETRY_CHANNEL, legacyRecoveryIpc.retry);
  setGhostSandboxDevToolsDisabled(app.isPackaged);
  setGhostAppContextProvider(currentGhostAppContext);
  setGhostModelPickerProvider((id, options, current, signal) => getGhostModelPicker().request(id, options, current, signal));
  setGhostMediaModelsProvider(getGhostConfigurableMediaModels);
  const describeGhostModel = (model: { id: string; group?: string }): string | undefined => {
    const key = modelDescriptionKey(model);
    return (key && rawMainString(`modelDescriptions.${key}`)) || undefined;
  };
  setGhostAgentModelsProvider(async (instanceId, agentDeviceId) => {
    const owner = activeOwnerScopeKey();
    const revision = ghostPeerAccessRevision?.(agentDeviceId);
    if (!findGhostForInstanceId(instanceId)?.enabled) {
      return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Plugin unavailable' };
    }
    if (agentDeviceId !== undefined) {
      const readRemote = readGhostAgentRemoteViews;
      const readRemoteEngines = readGhostAgentRemotePluginEngines;
      if (!readRemote && !readRemoteEngines) {
        return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Model catalog unavailable' };
      }
      const catalog = await ghostAgentModelsCache.catalog(
        owner,
        agentDeviceId,
        readRemote ? () => readRemote(agentDeviceId) : async () => [],
        readRemoteEngines ? () => readRemoteEngines(agentDeviceId) : undefined,
      );
      if (owner !== activeOwnerScopeKey() || revision !== ghostPeerAccessRevision?.(agentDeviceId) || !findGhostForInstanceId(instanceId)?.enabled) {
        return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Plugin unavailable' };
      }
      return withGhostModelDescriptions(catalog, describeGhostModel);
    }
    const views = await getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false, snapshotOnly: true });
    if (owner !== activeOwnerScopeKey() || !findGhostForInstanceId(instanceId)?.enabled) {
      return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Plugin unavailable' };
    }
    await waitForModelVisibilityMirror();
    if (owner !== activeOwnerScopeKey() || !findGhostForInstanceId(instanceId)?.enabled) return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Plugin unavailable' };
    const { getMakerIfReady } = await import('../maker-host/index.js');
    const maker = getMakerIfReady();
    if (owner !== activeOwnerScopeKey() || !findGhostForInstanceId(instanceId)?.enabled || !maker) {
      return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Model runtimes unavailable' };
    }
    const projected = withGhostModelDescriptions(
      projectGhostAgentModels(
        views,
        maker.listAvailableAgents(),
        getModelVisibilityOverride,
        getPluginModelPickerPluginEngines(),
      ),
      describeGhostModel,
    );
    if (!projected.ok) return projected;
    let modelGroupsSummary: ReturnType<typeof projectGhostModelGroups> = [];
    try {
      modelGroupsSummary = projectGhostModelGroups(readModelGroupsConfig().routes);
    } catch {
      modelGroupsSummary = [];
    }
    const withGroups = modelGroupsSummary.length > 0 ? { modelGroups: modelGroupsSummary } : {};
    if (!listGhostAgentLocations) return { ...projected, supportsRemoteRoutes: true, ...withGroups };
    const locations = await ghostAgentModelsCache.locations(owner, listGhostAgentLocations);
    if (owner !== activeOwnerScopeKey() || !findGhostForInstanceId(instanceId)?.enabled) {
      return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Plugin unavailable' };
    }
    return { ...projected, supportsRemoteRoutes: true, ...withGroups, ...(locations && revision === ghostPeerAccessRevision?.() ? { locations } : {}) };
  });
  setGhostModelPreferencesProvider(createGhostModelPreferencesProvider({
    getGhost: findGhostForInstanceId,
    ownerKey: activeOwnerScopeKey,
    read: readHostModelPreferences,
    apply: applyHostModelFavorite,
  }));
  setGhostWakeHandler(async (ghostId) => {
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost || !ghost.enabled) return { state: 'off' };
    const runtimeId = installedGhostStoragePart(ghost);
    if (runtime.stateOf(runtimeId) === 'fused') return { state: 'fused' };
    noteGhostInteractiveActivity(runtimeId);
    const spawned = await runtime.spawn(ghost);
    return { state: spawned.ok ? spawned.state : runtime.stateOf(runtimeId) };
  });
  const ghostKv = createGhostKvStore({
    getRootDir: () => ownerScopedUserDataPath('ghost-kv'),
    log,
    validate: (instance, value) => (readPluginHostUi(instance)?.host.settings ?? [])
      .every(field => !Object.hasOwn(value, field.id) || isGhostHostUiSettingValue(field, value[field.id])),
    onWrite: instance => {
      if (readPluginHostUi(instance)?.host.settings?.length) notifyAppSettingsChanged(`plugins.${instance}`);
    },
  });
  ghostSetupKvStore = ghostKv;
  configurePluginSettings({
    entries: () => [...listPluginHostUi()].flatMap(entry => entry.host.settings?.length ? [{
      instance: entry.config.plugin!.instance, title: entry.ghost.manifest.name, settings: entry.host.settings,
      assertCurrent: () => {
        entry.config.plugin!.assertCurrent();
        if (readPluginHostUi(entry.config.plugin!.instance) !== entry) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
      },
    }] : []),
    read: instance => ghostKv.read(instance),
    write: (instance, value) => {
      ghostKv.write(instance, value);
      getGhostSetupChangeBus().emit(instance, { source: 'kv' });
    },
  });
  const ghostInstalled = (ghostId: string): boolean => {
    if (isAppSessionBoundaryPending()) return false;
    const manager = getGhostManager();
    const target = typeof manager.readInstalledInstanceTarget === 'function'
      ? manager.readInstalledInstanceTarget(ghostId)
      : undefined;
    if (target) return isGhostAvailableForActiveSession(installedGhostStoragePart(target));
    return findGhostForInstanceId(ghostId) !== null;
  };
  setGhostKvStore({
    captureTarget: ghostInstallMutationTargetFor,
    isTargetCurrent: (ghostId, expectedTarget) => expectedTarget != null &&
      ghostInstallMutationTargetFor(ghostId) === expectedTarget,
    read: (ghostId) => (ghostInstalled(ghostId) ? ghostKv.read(ghostId) : {}),
    write: (ghostId, value) => {
      if (!ghostInstalled(ghostId)) return;
      ghostKv.write(ghostId, value);
      getGhostSetupChangeBus().emit(ghostId, { source: 'kv' });
    },
  });
  setGhostModelsHandler(({ ghostId, method, readBodyText, isCurrent }) => {
    const ghost = findGhostForInstanceId(ghostId);
    return handleGhostModelsRequest({
      ghostId, method, readBodyText, isCurrent,
      needs: () => (ghost ? ghost.manifest.models : null),
      store: publishedModelsStore(),
      onChanged: () => broadcastGhostsChanged(getGhostManager().list()),
    });
  });
  setGhostHarnessesHandler(({ ghostId, method, readBodyText, isCurrent }) => {
    const ghost = findGhostForInstanceId(ghostId);
    return handleGhostHarnessesRequest({
      ghostId, method, readBodyText, isCurrent,
      declared: () => (ghost ? ghost.manifest.harnesses : null),
      store: publishedHarnessesStore(),
      onChanged: (previous, current) => {
        reconcilePluginHarnesses();
        if (ghost && isByokAcpBridgeManifest(ghost.manifest)
          && hasPublishedNativePluginRoute(ghost, previous) !== hasPublishedNativePluginRoute(ghost, current)) {
          republishGhostRoster({ projectionOnly: true });
        }
      },
    });
  });
  setGhostEngineSettingsHandler(({ ghostId, method, readBodyText, isCurrent }) => {
    const ghost = findGhostForInstanceId(ghostId);
    return handleGhostEngineSettingsRequest({
      method, readBodyText, isCurrent,
      declared: () => (ghost ? ghost.manifest.harnesses : null),
      registeredEngine: (harnessId) => {
        const engine = getPluginHarnessRegistry().list()
          .find((harness) => harness.ghostId === ghostId && harness.harnessId === harnessId);
        return engine && { ...engine, models: engine.models?.length ? engine.models : getCachedPluginHarnessModels(engine.key) };
      },
      consumeUserGesture: () => getGhostErrandSlot().consumeUserGesture(ghostId),
      open: (harnessId) => {
        const engine = getPluginHarnessRegistry().list()
          .find((harness) => harness.ghostId === ghostId && harness.harnessId === harnessId);
        if (!engine || !isCurrent()) return false;
        return openMainWindowPluginEngineSettings(engine.key);
      },
    });
  });
  configurePluginHarnessRegistry({
    listGhosts: availableGhosts,
    canRelayByokModels: (ghostId) => readByokModelRelayOrganization(ghostId) !== null,
    boundByokModels: readBoundByokModels,
    isAvailable: isGhostAvailableForActiveSession,
    readAvailability: (ghostId) => publishedHarnessesStore().read(ghostId),
    uiLocale: () => currentGhostAppContext().context.uiLocale,
    ownerScopeKey: () => JSON.stringify({
      ...captureDataOwnerBroadcastScope(),
      boundaryPending: isAppSessionBoundaryPending(),
    }),
    spawn: (ghostId, harnessId, options) => getGhostNodeRuntimeBroker().spawnHarness(ghostId, harnessId, options),
    requestRefresh: (ghostId) => sendToGhostLogic(ghostId, { type: 'harnesses-refresh-requested' }),
    readUsage: async (ghostId, harnessId, accountDir, feedback) => {
      const owner = captureDataOwnerBroadcastScope();
      const response = await getGhostNodeRuntimeBroker().handleRequest(ghostId, {
        type: 'node-request', method: 'usage',
        params: { harnessId, ...(accountDir !== undefined ? { accountDir } : {}) },
        timeoutMs: 55_000,
      }, { usageFeedback: feedback ?? {} });
      if (!isDataOwnerBroadcastScopeCurrent(owner)) return null;
      if (response.ok) return response.result;
      if (response.errorCode === 'TIMEOUT' || (response.errorCode === 'PROTOCOL_ERROR'
        && (response.data as { reason?: unknown } | null)?.reason === 'usage-timeout')) return PLUGIN_USAGE_TIMEOUT;
      switch (response.errorCode) {
        case 'RATE_LIMITED':
        case 'PROCESS_START_FAILED':
        case 'PROCESS_EXITED':
        case 'PROTOCOL_ERROR':
        case 'INTERNAL':
          return PLUGIN_USAGE_WORKER_FAILURE;
        default:
          return null;
      }
    },
    callAccount: async (ghostId, method, params, timing) => {
      const owner = captureDataOwnerBroadcastScope();
      const response = await getGhostNodeRuntimeBroker().handleRequest(ghostId, {
        type: 'node-request', method, params, ...timing,
      });
      return response.ok && isDataOwnerBroadcastScopeCurrent(owner) ? response.result : null;
    },
    accountRoot: pluginEngineAccountRoot,
    usagePersistence: createPluginHarnessUsagePersistence(),
    log,
  });
  setGhostSecretsHandler(async ({ ghostId, method, pathname, readBodyText, isCurrent }) => {
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost) return { status: 404 };
    const networkSecretDecls = ghost.manifest.network?.secrets ?? [];
    const nodeSecretDecls = (ghost.manifest.node?.secretBindings ?? []).filter(
      (s) => !s.oauthSecret,
    );
    const userSecretKeys = networkSecretDecls
      .filter(
        (s) => s.source !== 'login-email' && s.source !== 'oauth' && s.source !== 'oidc-token',
      )
      .map((s) => s.key)
      .concat(nodeSecretDecls.map((s) => s.key));
    const identitySecretKeys = networkSecretDecls
      .filter((s) => s.source === 'login-email')
      .map((s) => s.key);
    const managedSecretDecls = networkSecretDecls.filter((s) => s.source === 'oidc-token');
    const connectionResolution =
      managedSecretDecls.length > 0
        ? (() => {
            try {
              return resolveConnectionAudienceForGhost(ghostId);
            } catch {
              return null;
            }
          })()
        : null;
    const managedSecretStates = managedSecretDecls.map((s) => ({
      key: s.key,
      saved: isConnectionSecretReady(ghostSecretExplicitInjectHosts(s.inject), connectionResolution),
    }));
    const ghCliSecretDecls = canUseGithubHostCredentials(ghost)
      ? networkSecretDecls.filter((s) => s.source === 'gh-cli')
      : [];
    const ghCliAvailable =
      method === 'GET' && pathname === '/secrets' && ghCliSecretDecls.length > 0
        ? await getSharedGhCliTokenSource().probeAvailability() || Boolean(await readGithubAppToken().catch(() => null))
        : false;
    return handleGhostSecretsRequest({
      method,
      pathname,
      readBodyText,
      isCurrent,
      userSecretKeys,
      checkSecretKeys: networkSecretDecls.filter((s) => s.check && (!s.source || s.source === 'user')).map((s) => s.key),
      checkSecret: (key, value) => {
        const secret = networkSecretDecls.find((s) => s.key === key)!;
        return checkGhostSecret({ instanceKey: ghostId, secret, value, isCurrent,
          fetch: (url, init) => outboundFetch(url, init) });
      },
      identitySecretKeys,
      managedSecretStates,
      hostCredentialStates: ghCliSecretDecls.map((s) => ({
        key: s.key,
        source: 'gh-cli' as const,
        available: ghCliAvailable,
        managedSetup: true,
      })),
      getLoginEmail: () => getAuthState().user?.email ?? null,
      ghostId,
      vault: {
        saved: (id, key) => readGhostSecret(id, key) !== null,
        tail: (id, key) => readGhostSecretTail(id, key),
        store: (id, key, value) => {
          const stored = storeGhostSecret(id, key, value);
          if (stored) getGhostSetupChangeBus().emit(id, { source: 'secret', ref: key });
          return stored;
        },
        remove: (id, key) => {
          removeGhostSecret(id, key);
          getGhostSetupChangeBus().emit(id, { source: 'secret', ref: key });
        },
      },
      onStored: (secretKey) => {
        const label =
          networkSecretDecls.find((s) => s.key === secretKey)?.label ??
          nodeSecretDecls.find((s) => s.key === secretKey)?.label ??
          secretKey;
        broadcastGhostHostNotice(ghostId, { textKey: 'secretSaved', textArgs: { name: label } });
      },
      log,
    });
  });
  setGhostOauthHandler(async ({ ghostId, method, pathname, readBodyText, isCurrent }) => {
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost) return { status: 404 };
    const runtimeManifest = ghost.manifest;
    const oauthSecrets = new Map<string, GhostOauthDecl>();
    for (const s of runtimeManifest.network?.secrets ?? []) {
      if (s.source === 'oauth' && s.oauth) oauthSecrets.set(s.key, s.oauth);
    }
    return handleGhostOauthRequest({
      method,
      pathname,
      readBodyText,
      isCurrent,
      oauthSecrets,
      networkHosts: runtimeManifest.network?.hosts,
      manager: getGhostOauthAccountManager(),
      ghostId,
      isTokenBrokerAuthorized: (id, brokerSlug) =>
        isGhostTokenBrokerAuthorized(id, 'runtime', undefined, brokerSlug),
      withMutationLock: withActiveOwnerGhostOauthMutationLock,
      onChanged: (secretKey) => {
        getGhostSetupChangeBus().emit(ghostId, { source: 'oauth', ref: secretKey });
        broadcastGhostsChanged(getGhostManager().list(), false, { projectionOnly: true });
      },
      log,
    });
  });
  setGhostConnectionsHandler(async ({ ghostId, method, pathname, readBodyText, isCurrent, confirmConnection }) => {
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost) return { status: 404 };
    const connectionDecls = ghost.manifest.network?.connections ?? [];
    const decls = new Map<string, { label: string; maxConnections: number; source?: 'glab-cli' }>();
    for (const c of connectionDecls) {
      decls.set(c.key, {
        label: c.label,
        maxConnections: c.maxConnections ?? GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL,
        ...(c.source === 'glab-cli' ? { source: 'glab-cli' as const } : {}),
      });
    }
    const allowGlab = connectionDecls.some((c) => c.source === 'glab-cli') && canUseGitlabHostCredentials(ghost);
    return handleGhostConnectionsRequest({
      method,
      pathname,
      readBodyText,
      isCurrent,
      decls,
      manager: getGhostConnectionManager(),
      ...(allowGlab ? { readGlabHosts: () => glabCliTokenSource.listLoggedInHosts() } : {}),
      ghostId,
      confirmAddHost: async (declLabel, host) => {
        if (confirmConnection) return confirmConnection(declLabel, host);
        const ghostName = (findGhostForInstanceId(ghostId))?.manifest.name ?? ghostId;
        return confirmInWindow(getDeepLinkMainWindow(), {
          title: t('settings.ghosts.connections.confirmTitle'),
          message: t('settings.ghosts.connections.confirmMessage')
            .replaceAll('{{name}}', ghostName)
            .replaceAll('{{host}}', host),
          detail: t('settings.ghosts.connections.confirmDetail').replaceAll('{{label}}', declLabel),
          confirmText: t('settings.ghosts.connections.confirmAllow'),
          cancelText: t('settings.ghosts.connections.confirmCancel'),
          bringToFront: true,
        });
      },
      onChanged: (declKey) => {
        getGhostSetupChangeBus().emit(ghostId, { source: 'connection', ref: declKey });
      },
      onAdded: (declKey) => {
        const label = connectionDecls.find((c) => c.key === declKey)?.label ?? declKey;
        broadcastGhostHostNotice(ghostId, { textKey: 'connectionAdded', textArgs: { label } });
      },
      log,
    });
  });
  app.on('before-quit', () => {
    ghostIdleReaperSingleton?.dispose();
    hostToolPollGuardSingleton?.clear();
    runtimeSingleton?.destroyAll();
    nodeRuntimeBrokerSingleton?.destroyAll();
    changeChecksSingleton?.dispose();
    void getGhostBrowserExtensionSlot().dispose();
  });
  const suspendPluginApps = () => { void revokePluginAppServers().catch(() => log.warn('plugin page revocation on suspend failed')); };
  const stopSuspendPluginApps = onPowerMonitorEvent('suspend', suspendPluginApps);
  onQuit('plugin-ui', async () => { stopSuspendPluginApps(); await revokePluginAppServers(); }, 'async');
  registerLibraryQuit(onQuit, () => librarySlotSingleton);
  onQuit('plugin-downloads', async () => {
    await pluginDownloads.stopAndWait();
    await Promise.all([...anonymousDownloadRoots].map(async ([id, { root, scope }]) => {
      await stopPluginAppInstance(id);
      await getGhostNodeRuntimeBroker().stopAndWait(id);
      await pluginDownloads.removePlugin(id, root, scope);
    }));
  }, 'async');

  const activateGhostsAndMigrateLegacyAccounts = (): 'completed' | 'retry-pending' => {
    const ghosts = manager.list();
    reconcilePluginHarnesses(ghosts);
    for (const ghost of ghosts) spawnIfResident(ghost);
    void manager.reconcilePendingRootNamespaces(false).catch((error) => {
      log.warn('namespace migration reconcile failed', {
        err: error instanceof Error ? error.message : String(error),
      });
    });
    let legacyMigrationNeedsRetry = false;
    const activeOwnerId = getActiveAppSession().dataOwnerId;
    const canMigrateLegacyAccounts =
      getAppCapabilities().canUseCindyAccountServices &&
      activeOwnerId !== null &&
      hasLegacyOwnerNamespaceClaim(activeOwnerId);
    const canMigrateLegacyAccountTarget = (id: string): boolean => {
      if (!canMigrateLegacyAccounts) return false;
      const ghost = findGhostForPhysicalStoragePart(id);
      if (ghost?.manifest.id !== id || ghost.approval?.state !== 'approved') return false;
      const receipt = manager.readApprovedInstallReceipt(id, ghost.approval.revision);
      return receipt !== null && (receipt.legacyFirstPartyEligible === true ||
        (ghost.builtin === true && isCindyOfficialTrustInfo(receipt.trust)));
    };
    const canMigrateLegacyOauthTarget = (id: string, secretKey: string): boolean => {
      if (!canMigrateLegacyAccountTarget(id)) return false;
      const decl = findGhostForPhysicalStoragePart(id)?.manifest.network?.secrets?.find(
        (secret) => secret.key === secretKey && secret.source === 'oauth',
      )?.oauth;
      if (!decl) return false;
      if (id === XD_ATLASSIAN_GHOST_ID) return decl.tokenBroker === 'jira';
      return decl.tokenBroker === undefined && typeof decl.clientId === 'string' &&
        decl.clientId.trim().length > 0 && [
          'https://oauth2.googleapis.com/token',
          'https://accounts.google.com/o/oauth2/token',
          'https://www.googleapis.com/oauth2/v4/token',
        ].includes(decl.tokenUrl);
    };
    if (
      canMigrateLegacyOauthTarget(XD_ATLASSIAN_GHOST_ID, XD_ATLASSIAN_SECRET_KEY)
    ) {
      try {
        const legacyDir = path.join(app.getPath('userData'), 'safe-storage');
        const migration = migrateAtlassianAccountsWithResult({
          readLegacyRefreshToken: () =>
            readLegacyEncryptedSecret(path.join(legacyDir, LEGACY_JIRA_RT_FILE)),
          readLegacyConnection: () =>
            readLegacyJson(path.join(legacyDir, LEGACY_JIRA_CONNECTION_FILE), (raw) => {
              if (!raw || typeof raw !== 'object') return null;
              const candidate = raw as { email?: unknown };
              return { email: typeof candidate.email === 'string' ? candidate.email : null };
            }),
          vault: {
            read: (ghostId, storageKey) => readGhostSecret(ghostId, storageKey),
            store: (ghostId, storageKey, value) => storeGhostSecret(ghostId, storageKey, value),
            remove: (ghostId, storageKey) => removeGhostSecret(ghostId, storageKey),
          },
          log,
        });
        if (migration.retryPending) legacyMigrationNeedsRetry = true;
        if (migration.migrated > 0) {
          getGhostSetupChangeBus().emit(XD_ATLASSIAN_GHOST_ID, {
            source: 'oauth',
            ref: XD_ATLASSIAN_SECRET_KEY,
          });
        }
      } catch (err) {
        legacyMigrationNeedsRetry = true;
        log.warn('xd-atlassian 搬账意外失败(不阻断启动)', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (
      canMigrateLegacyAccountTarget(CINDY_GITHUB_GHOST_ID)
    ) {
      try {
        const legacyDir = path.join(app.getPath('userData'), 'safe-storage');
        const migration = migrateGithubAccountsWithResult({
          readLegacyToken: () =>
            readLegacyEncryptedSecret(path.join(legacyDir, LEGACY_GITHUB_TOKEN_FILE)),
          readLegacyConnection: () =>
            readLegacyJson(path.join(legacyDir, LEGACY_GITHUB_CONNECTION_FILE), (raw) => {
              if (!raw || typeof raw !== 'object') return null;
              const candidate = raw as { host?: unknown };
              return { host: typeof candidate.host === 'string' ? candidate.host : null };
            }),
          vault: {
            read: (ghostId, storageKey) => readGhostSecret(ghostId, storageKey),
            store: (ghostId, storageKey, value) => storeGhostSecret(ghostId, storageKey, value),
          },
          log,
        });
        if (migration.retryPending) legacyMigrationNeedsRetry = true;
        if (migration.migrated > 0) {
          getGhostSetupChangeBus().emit(CINDY_GITHUB_GHOST_ID, {
            source: 'secret',
            ref: CINDY_GITHUB_SECRET_KEY,
          });
        }
      } catch (err) {
        legacyMigrationNeedsRetry = true;
        log.warn('cindy-github 搬账意外失败(不阻断启动)', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (
      canMigrateLegacyAccountTarget(CINDY_GITLAB_GHOST_ID)
    ) {
      try {
        const legacyDir = path.join(app.getPath('userData'), 'safe-storage');
        const migration = migrateGitlabAccountsWithResult({
          readLegacyToken: () =>
            readLegacyEncryptedSecret(path.join(legacyDir, LEGACY_GITLAB_TOKEN_FILE)),
          legacyTokenExists: () => {
            try {
              return fs.existsSync(path.join(legacyDir, LEGACY_GITLAB_TOKEN_FILE));
            } catch {
              return false;
            }
          },
          readLegacyConnection: () =>
            readLegacyJson(path.join(legacyDir, LEGACY_GITLAB_CONNECTION_FILE), (raw) => {
              if (!raw || typeof raw !== 'object') return null;
              const candidate = raw as { baseUrl?: unknown; username?: unknown };
              return {
                baseUrl: typeof candidate.baseUrl === 'string' ? candidate.baseUrl : null,
                username: typeof candidate.username === 'string' ? candidate.username : null,
              };
            }),
          manager: getGhostConnectionManager(),
          log,
        });
        if (migration.retryPending) legacyMigrationNeedsRetry = true;
        if (migration.migrated > 0) {
          getGhostSetupChangeBus().emit(CINDY_GITLAB_GHOST_ID, {
            source: 'connection',
            ref: CINDY_GITLAB_CONNECTION_KEY,
          });
        }
      } catch (err) {
        legacyMigrationNeedsRetry = true;
        log.warn('cindy-gitlab 搬账意外失败(不阻断启动)', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return legacyMigrationNeedsRetry ? 'retry-pending' : 'completed';
  };

  void app.whenReady().then(() => {
    bindForgePackStagingTempDir(() => app.getPath('temp'));
    onAuthStateChange(() => {
      if (!isAppSessionBoundaryPending()) warmRuntimePluginSettings();
      connectionTokenProviderSingleton?.clearAll();
      invalidateForgePackTicketsForOwner(getActiveAppSession());
      ghostSessionFocusByWebContents.clear();
      if (!getAppCapabilities().canUseCindyAccountServices) suspendCindyAccountGhosts();
      broadcastGhostsChanged(manager.list());
      broadcastGhostUnreadSnapshot();
    });
  });

  stableOwnerPostCommitTask = async (reason, scope) => {
    if (isHostClientMode()) return 'completed';
    warmRuntimePluginSettings();
    scheduleHandoffSweep(scope);
    const outcome = await scheduleBuiltinReconcile(reason, scope);
    if (outcome === 'deferred') return outcome;
    if (
      activeOwnerScopeKey() !== scope.scopeKey ||
      getActiveAppSession().dataOwnerId !== scope.dataOwnerId
    ) {
      return 'deferred';
    }
    const activationOutcome = activateGhostsAndMigrateLegacyAccounts();
    activatePluginEventListeners();
    if (
      activeOwnerScopeKey() !== scope.scopeKey ||
      getActiveAppSession().dataOwnerId !== scope.dataOwnerId
    ) {
      return 'deferred';
    }
    return outcome === 'failed'
      ? 'failed'
      : outcome === 'retry-pending' || activationOutcome === 'retry-pending'
        ? 'retry-pending'
        : 'completed';
  };

  ipcMain.handle('ghost-pipe:ping', event => {
    assertEmbeddedPluginPipeOwner(isHostClientMode());
    return pingPluginLogic(ghostIdForLogicWebContents(event.sender.id),
      requireGhostAvailableForActiveSession, id => nativePluginUi.consumers(id));
  });
  const executionPipe = createGhostExecutionPipe({
    dispatcher: () => getGhostPipeDispatcher(),
    fetch: (id, payload) => getGhostNetworkSlot().handleFetchRequest(id, payload),
    network: (id, payload) => getGhostNetworkSlot().handleNetworkRequest(id, payload),
    files: (id, payload, current) => getGhostFsSlot().handleFsRequest(id, payload, current),
    library: (id, payload) => getGhostLibrarySlot().handleLibraryRequest(id, payload),
    download: (id, payload, current) => pluginDownloads.handle(id, payload, current),
    node: (id, payload, current) => {
      const broker = getGhostNodeRuntimeBroker();
      return broker.trackNodeRequest(id, payload, sharedGuest =>
        pluginDownloads.withNodeDownloads(id, payload as Record<string, unknown>,
          request => broker.handleRequest(id, request, { sharedGuest }), current));
    },
    hostTools: requestPluginHostToolCall,
    warn: (message, details) => log.warn(message, details),
  });
  const readGhostResourceUsage = createGhostResourceUsageReader({
    findGhost: findGhostForInstanceId,
    readOwner: getActiveAppSession,
    ghostIdForLogicWebContents,
  });
  const sessionStateSlot = new GhostSessionStateSlot({
    getGhost: findGhostForInstanceId,
    readSessions: (sessionIds) => readGhostSessionStateRows(getDbClient(), sessionIds),
  });
  registerPluginInteraction(event => ghostIdForLogicWebContents(event.sender.id) ?? undefined, ipcMain => {
  ipcMain.handle('ghost-pipe:send', async (event, payload: unknown) => {
    assertEmbeddedPluginPipeOwner(isHostClientMode());
    const id = ghostIdForLogicWebContents(event.sender.id);
    if (!id) throwIpcError('PERMISSION_DENIED', '非意识电子脑上下文');
    requireGhostAvailableForActiveSession(id);
    const type = (payload as { type?: unknown } | null)?.type;
    return runTrackedGhostPipeRequest(id, payload, async () => {
    const coreResult = executionPipe(id, payload, () => !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id);
    if (coreResult !== undefined) return coreResult;
    if (type === 'context-usage-request') {
      const owner = ghostOwnerScope.capture();
      const ownerId = getActiveAppSession().dataOwnerId;
      const { getMakerIfReady } = await loadMakerHost();
      if (ownerId == null || getCurrentDbClientUserId() !== ownerId || !ghostOwnerScope.isCurrent(owner) ||
        !ghostOwnerScope.isStable(owner) || event.sender.isDestroyed() || ghostIdForLogicWebContents(event.sender.id) !== id) {
        return { ok: false, errorCode: 'PERMISSION_DENIED' };
      }
      return readBoundContextUsage(payload, {
        boundSession: callId => dispatcherSingleton?.pendingCallSessionIdFor(id, callId) ?? null,
        subscriber: () => findGhostHostToolTargetForInstanceId(id),
        session: sessionId => getMakerIfReady()?.getSession(sessionId),
      });
    }
    if (type === 'session-state-request') {
      const owner = ghostOwnerScope.capture();
      const ownerId = getActiveAppSession().dataOwnerId;
      return sessionStateSlot.handleRequest(id, payload, () =>
        ownerId != null && getCurrentDbClientUserId() === ownerId &&
        ghostOwnerScope.isCurrent(owner) && ghostOwnerScope.isStable(owner) &&
        !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id);
    }
    if (type === 'ui-state-update') return publishPluginUiControl(id, payload);
    if (type === 'recommendations-update') {
      const ghost = findGhostForInstanceId(id);
      if (!ghost || !ghost.enabled) return { ok: false, errorCode: 'GHOST_ASLEEP' };
      return replaceGhostRecommendations(id, (payload as { items?: unknown }).items);
    }

    if (type === 'change-checks-request') return getGhostChangeChecks().request(id, payload);
    if (type === 'change-check-result') {
      getGhostChangeChecks().result(id, payload);
      return { ok: true };
    }
    if (type === 'host-request') {
      const kind = (payload as { kind?: unknown } | null)?.kind;
      if (kind === 'app-context') return currentGhostAppContext();
      if (kind === 'capabilities') {
        const ghost = findGhostForInstanceId(id);
        return buildGhostHostCapabilities({
          hostVersion: app.getVersion(),
          hostKind: 'desktop',
          surfaces: {
            card: true,
            mcpApps: true,
            nativeUi: true,
            pick: true,
            form: true,
            mobileRelay: true,
          },
          features: {
            'task.autoRenameGuard': true,
            'task.contextSnapshot': true,
            'scheduler.dedicatedSession': true,
            'scheduler.modelGroup': true,
            'scheduler.prTrigger': true,
            'models.remoteRoutes': true,
            [GHOST_FEATURE_MODELS_PUBLIC_PRICES]: Boolean(getActiveCatalog().modelRegistry),
            'models.byokPluginRelay': true,
            'tasks.hiddenTasks': true,
            'tasks.pluginDefaultModel': true,
            'card.liveSlots': true,
            'card.taskArchive': true,
            'card.copyLink': true,
          },
          manifest: ghostManifestWithApprovedHostTools(ghost),
          catalogServices: hostServiceCatalog.projectForCapabilities(),
        });
      }
      if (kind === 'control-points') return { ok: true, points: ghostControlPointInfo(id) };
      if (kind === 'org-im-status') return readOrgImStatus(payload, readRegisteredOrgImLane);
      if (kind === 'open-org-im-settings') return openOrgImSettings(id, payload, {
        getGhost: findGhostForInstanceId,
        isOfficialTrust: trust => isCindyOfficialTrustInfo(trust as InstalledGhost['trust']),
        consumeUserGesture: ghostId => getGhostErrandSlot().consumeUserGesture(ghostId),
        open: (section, connect) => openMainWindowSettingsNavigation(
          { deviceId: getDeviceId(), tab: 'im-bot', section },
          captureDataOwnerBroadcastScope(),
          connect ? { orgImConnect: connect } : undefined,
        ),
      });
      if (kind === 'cindy-preference') {
        return getGhostConfiguredMediaModel(
          id,
          (payload as { capability?: unknown } | null)?.capability,
        );
      }
      return readGhostResourceUsage(id, kind, () => !event.sender.isDestroyed() &&
        ghostIdForLogicWebContents(event.sender.id) === id && isGhostAvailableForActiveSession(id));
    }
    if (type === 'cindy-request' || type === 'model-request') {
      const callId = (payload as { callId?: unknown } | null)?.callId;
      const sessionId = getPluginTaskSourceSessionId(id, typeof callId === 'string' ? callId : undefined);
      return withCindyMediaBillingSession(sessionId, () =>
        getGhostCindySlot().handleModelRequest(id, payload, sessionId),
      );
    }

    if (type === 'device-sync-request') return pluginDeviceSync.handle(id, payload);
    if (type === 'live-screen-view-request') return pluginLiveScreenViews.handle(id, payload);

    if (type === 'agent-request') {
      return getGhostAgentSlot().handleRequest(id, payload);
    }
    if (type === 'observe-request') {
      if (findGhostForInstanceId(id)?.manifest.agent?.observe !== true) {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      if ((payload as { mobilePageId?: unknown } | null)?.mobilePageId !== undefined) {
        return { ok: false, error: { code: 'UNSUPPORTED_CAPABILITY', message: 'UNSUPPORTED_CAPABILITY', retryable: false } };
      }
      const owner = getActiveDataOwnerPushStamp();
      const isCurrent = () => {
        const current = getActiveDataOwnerPushStamp();
        return owner.dataOwnerId === current.dataOwnerId && owner.ownerGeneration === current.ownerGeneration &&
          !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id;
      };
      const confirmCapability = (facts: GhostInstallConsentFacts) => {
        const window = getDeepLinkMainWindow();
        if (!window || !isTrustedAppRendererWindow(window)) return Promise.resolve(false);
        return createWindowGhostInstallConsentPrompt(window.webContents)({ purpose: 'task-capability', initiator: 'user', origin: 'local-file', facts });
      };
      try {
        if (!await requestPluginTaskApproval(id, isCurrent, confirmCapability, false, 'observe')) {
          return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
        }
      } catch {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      const revision = pluginObserveAuthorizationRevision(id);
      return handlePluginObserveRequest(pluginObserveAdapter, payload, () => {
        if (isAppSessionBoundaryPending() || !isCurrent() || !revision || pluginObserveAuthorizationRevision(id) !== revision)
          throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' });
      }, () => hasPluginHostToolGroupApproval(findGhostForInstanceId(id), 'history'));
    }
    if (type === 'companions-request') {
      if (findGhostForInstanceId(id)?.manifest.agent?.companions !== true) {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      if ((payload as { mobilePageId?: unknown } | null)?.mobilePageId !== undefined) {
        return { ok: false, error: { code: 'UNSUPPORTED_CAPABILITY', message: 'UNSUPPORTED_CAPABILITY', retryable: false } };
      }
      const owner = getActiveDataOwnerPushStamp();
      const isCurrent = () => {
        const current = getActiveDataOwnerPushStamp();
        return owner.dataOwnerId === current.dataOwnerId && owner.ownerGeneration === current.ownerGeneration &&
          !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id;
      };
      const confirmCapability = (facts: GhostInstallConsentFacts) => {
        const window = getDeepLinkMainWindow();
        if (!window || !isTrustedAppRendererWindow(window)) return Promise.resolve(false);
        return createWindowGhostInstallConsentPrompt(window.webContents)({ purpose: 'task-capability', initiator: 'user', origin: 'local-file', facts });
      };
      const answering = (payload as { kind?: unknown } | null)?.kind === 'answer';
      if (answering && findGhostForInstanceId(id)?.manifest.agent?.targets !== true) {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      try {
        const capabilities: PluginTaskCapability[] = answering ? ['companions', 'tasks', 'targets'] : ['companions'];
        for (const capability of capabilities) {
          if (!await requestPluginTaskApproval(id, isCurrent, confirmCapability, false, capability)) {
            return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
          }
        }
      } catch {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      const revision = pluginCompanionAuthorizationRevision(id);
      const targetRevision = answering ? pluginTargetAuthorizationRevision(id) : null;
      return handlePluginCompanionRequest(pluginCompanionAdapter, pluginCompanionHub, payload, {
        ghostId: id,
        sharedGuest: isPluginHostToolSharedGuestCaller(id, undefined, getPendingGhostCallLookup(), isSharedGuestTurnActive),
        assertAuthorized: () => {
          if (!isCurrent() || !revision || pluginCompanionAuthorizationRevision(id) !== revision ||
              (answering && (!targetRevision || pluginTargetAuthorizationRevision(id) !== targetRevision)))
            throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' });
        },
      });
    }
    if (type === 'tasks-request' || type === 'targets-request') {
      const owner = getActiveDataOwnerPushStamp();
      const pageId = (payload as { mobilePageId?: unknown }).mobilePageId;
      const pageCurrent = pageId === undefined ? undefined : mobilePluginPages?.captureSource(pageId, id);
      if (pageId !== undefined && !pageCurrent) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      const isCurrent = () => {
        const current = getActiveDataOwnerPushStamp();
        return owner.dataOwnerId === current.dataOwnerId && owner.ownerGeneration === current.ownerGeneration &&
          !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id && (!pageCurrent || pageCurrent());
      };
      if (type === 'targets-request' && pageId !== undefined) throw new Error('UNSUPPORTED_CAPABILITY');
      if (type === 'targets-request' && findGhostForInstanceId(id)?.manifest.agent?.targets !== true) {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      const wantsDelegation = type === 'targets-request' &&
        (payload as { kind?: unknown })?.kind === 'send' &&
        (payload as { delegation?: unknown })?.delegation !== undefined;
      if (wantsDelegation && !pluginTargetSlot.supportsDelegationExecution()) {
        return { ok: false, error: { code: 'UNSUPPORTED_CAPABILITY', message: 'UNSUPPORTED_CAPABILITY', retryable: false } };
      }
      const confirmCapability = (facts: GhostInstallConsentFacts) => {
        const pageId = (payload as { mobilePageId?: string }).mobilePageId;
        if (pageId) {
          const permissions = facts.kind === 'update' ? facts.added : facts.permissions;
          const interpolate = (key: string, args: Record<string, string> = {}) => Object.entries(args).reduce((value, [name, replacement]) => value.replaceAll(`{{${name}}}`, replacement), t(key));
          return showMobilePluginTaskPermission(id, pageId, {
            title: t('settings.ghosts.installConsent.addedTitle'), message: '',
            detail: permissions.map(item => [interpolate(`settings.ghosts.perm.${item.labelKey}`, item.labelArgs), item.detailKey ? interpolate(`settings.ghosts.perm.${item.detailKey}`, item.detailArgs) : item.detail].filter(Boolean).join('\n')).join('\n\n'),
            allow: t('settings.ghosts.connections.confirmAllow'), cancel: t('settings.ghosts.installConsent.cancel'),
          });
        }
        const window = getDeepLinkMainWindow();
        if (!window || !isTrustedAppRendererWindow(window)) return Promise.resolve(false);
        return createWindowGhostInstallConsentPrompt(window.webContents)({ purpose: 'task-capability', initiator: 'user', origin: 'local-file', facts });
      };
      const result = await handlePluginTaskRequest(id, type === 'targets-request' ? { type: 'tasks-request', kind: 'capabilities' } : payload, {
        getGhost: findGhostForInstanceId, handler: pluginTaskHandler, isCurrent,
        ensureAuthorized: () => requestPluginTaskApproval(id, isCurrent, confirmCapability),
        ensureTargetsAuthorized: () => requestPluginTaskApproval(id, isCurrent, confirmCapability, false, 'targets'),
      });
      if (type !== 'targets-request' || !result.ok) return result;
      try {
        if (!await requestPluginTaskApproval(id, isCurrent, confirmCapability, false, 'targets')) {
          return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
        }
      } catch {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      if (wantsDelegation) {
        try {
          if (!await requestPluginTaskApproval(id, isCurrent, confirmCapability, false, 'delegation')) {
            return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
          }
        } catch {
          return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
        }
      }
      const revision = pluginTargetAuthorizationRevision(id);
      const assertAuthorized = () => {
        if (!isCurrent() || !revision || pluginTargetAuthorizationRevision(id) !== revision)
          throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' });
      };
      try { return { ok: true, data: await pluginTargetSlot.handle(id, payload, assertAuthorized) }; }
      catch (error) {
        const rawCode = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.message : '');
        const code = ['PERMISSION_DENIED', 'UNSUPPORTED_CAPABILITY', 'HOST_NOT_READY', 'INVALID_PARAMS', 'INVALID_ATTACHMENTS', 'INVALID_INVOCATION', 'TASK_BUSY', 'TARGET_UNAVAILABLE', 'SUPERSEDED', 'REQUEST_KEY_CONFLICT', 'DELIVERY_UNCERTAIN', 'DELIVERY_REJECTED', 'STALE_REVISION', 'ROUTE_UNAVAILABLE'].includes(String(rawCode)) ? String(rawCode) : 'HOST_NOT_READY';
        return { ok: false, error: { code, message: code, retryable: code === 'TASK_BUSY' } };
      }
    }
    if (type === 'agent-errand-request') {
      return getGhostErrandSlot().handleRequest(id, payload);
    }

    if (type === 'pick-request') {
      const source = (payload as { mobilePageId?: unknown }).mobilePageId;
      const current = source === undefined ? undefined : mobilePluginPages?.captureSource(source, id);
      if (source !== undefined && !current) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      return getGhostPickSlot().handleRequest(id, payload, current);
    }
    if (type === 'workspace-request') {
      const source = (payload as { mobilePageId?: unknown }).mobilePageId;
      const current = source === undefined ? undefined : mobilePluginPages?.captureSource(source, id);
      if (source !== undefined && !current) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      const request = payload as Record<string, unknown>;
      const result = await getGhostWorkspaceSlot().handleRequest(id, source === undefined ? payload : { ...request, focus: false }, current);
      if (source !== undefined && request.focus === true && result.ok && current?.()) mobilePluginPages?.present(source as string, id, { kind: 'task', taskId: result.sessionId });
      return result;
    }
    if (type === 'preview-request') {
      return getGhostPreviewSlot().handleRequest(id, payload);
    }
    if (type === 'browser-extension-request') {
      return getGhostBrowserExtensionSlot().handleRequest(id, payload);
    }
    if (type === 'task-view-request') {
      return getGhostTaskViewSlot().handleRequest(id, payload);
    }
    if (type === 'routine-request') {
      const owner = activeOwnerScopeKey();
      const ghost = findGhostForInstanceId(id);
      return handleRoutineRequest(ghost ?? undefined, payload, () => {
        if (activeOwnerScopeKey() !== owner || !ghost) return false;
        const current = findGhostForInstanceId(id);
        return Boolean(
          current?.enabled &&
            ghostInstallApprovalToken(current.approval) ===
              ghostInstallApprovalToken(ghost.approval),
        );
      });
    }
    if (type === 'schedule-request') {
      return getGhostScheduleSlot().handleRequest(id, payload);
    }
    if (type === 'mail-draft-update' || type === 'mail-draft-read' || type === 'mail-draft-records') {
      const scope = captureDataOwnerBroadcastScope();
      const ghost = findGhostForInstanceId(id);
      if (!ghost?.enabled || (ghost.manifest as { mail?: unknown }).mail !== true) return { ok: false };
      const current = () => {
        if (!isDataOwnerBroadcastScopeCurrent(scope) || ghostIdForLogicWebContents(event.sender.id) !== id) return false;
        const live = findGhostForInstanceId(id);
        return Boolean(live?.enabled && (live.manifest as { mail?: unknown }).mail === true);
      };
      if (type === 'mail-draft-read') return getMailCardService().restore(id, payload, current);
      if (type === 'mail-draft-records') return getMailCardService().handleRecords(id, payload, current);
      return getMailCardService().handle(id, payload, current);
    }
    if (type === 'card-update') {
      const card = payload as { callId?: unknown; sourceCallId?: unknown };
      if (card.sourceCallId !== undefined) {
        if (typeof card.sourceCallId !== 'string' || typeof card.callId !== 'string') return { ok: true };
        const scope = captureDataOwnerBroadcastScope();
        const service = getGhostCardService();
        const target = service.callInfoOf(card.callId) ?? await getGhostCard(card.callId);
        if (!target || !isDataOwnerBroadcastScopeCurrent(scope) || ghostIdForLogicWebContents(event.sender.id) !== id ||
            !service.reopenForTool(id, card.callId, card.sourceCallId, { ghostId: target.ghostId, sessionId: target.sessionId ?? null })) return { ok: true };
      }
      getGhostCardService().handleCardUpdate(id, payload);
      return { ok: true };
    }
    if (type === GHOST_CARD_ACTION_ACK_TYPE) {
      return { ok: !isAppSessionBoundaryPending() && cardReplies.acknowledge(payload,
        () => cardActionPendingSingleton?.tracker.acknowledge(id, payload) === true) };
    }
    if (type === 'event-verdict') {
      getGhostSubscriptionGateway().handleVerdict(id, payload);
      return { ok: true };
    }
    if (type === 'file-open-result') {
      getGhostFileOpenerSlot().handleResult(id, payload);
      return { ok: true };
    }
    if (type === 'notify') {
      return getGhostNotifySlot().handleNotify(id, payload);
    }
    if (type === 'badge') {
      return getGhostBadgeSlot().handleBadge(id, payload);
    }
    if (type === 'confirm-request') {
      return getGhostConfirmSlot().handleRequest(id, payload);
    }
    if (type === 'form-request') {
      return getGhostFormSlot().handleRequest(id, payload);
    }
    if (type === 'model-picker-request') {
      const target = ghostInstallMutationTargetFor(id);
      return getGhostModelPicker().request(id, payload, () =>
        !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id &&
        target !== null && ghostInstallMutationTargetFor(id) === target);
    }
    throwIpcError('INVALID_PARAMS', '未知的管子消息类型');
    });
  });
  }, false);

  const windowReply = (channel: Parameters<typeof resolvePluginWindowReply>[0]) => (event: IpcMainInvokeEvent, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    return resolvePluginWindowReply(channel, raw, {
      document: event.senderFrame, replies: windowReplies,
      picker: (id, route, opts) => getGhostModelPicker().resolve(event.sender.id, id, route, opts),
      form: (id, answer) => getGhostFormDialogBridge()?.resolve(event.sender.id, id, answer) ?? false,
      forge: (id, confirmed) => getForgeOidcInstallConfirmBridge()?.resolve(id, confirmed) ?? false,
    });
  };
  ipcMain.handle('ghosts:model-picker:resolve', windowReply('ghosts:model-picker:resolve'));
  ipcMain.handle('ghosts:form:resolve', windowReply('ghosts:form:resolve'));
  ipcMain.handle('forge-oidc-install:resolve-confirm', windowReply('forge-oidc-install:resolve-confirm'));

  ipcMain.handle('ghosts:confirm:resolve', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const p = raw as { requestId?: unknown; confirmed?: unknown } | null;
    if (
      !p ||
      typeof p.requestId !== 'string' ||
      p.requestId.length === 0 ||
      p.requestId.length > 128
    ) {
      throwIpcError('INVALID_PARAMS', 'requestId must be a non-empty string');
    }
    const bridge = getGhostConfirmDialogBridge();
    if (!bridge) return { handled: false };
    return { handled: bridge.resolve(p.requestId, p.confirmed, event.sender.id) };
  });

  ipcMain.handle('ghosts:install-consent:resolve', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    return { handled: resolveWindowGhostInstallConsent(event.sender.id, raw) };
  });

  ipcMain.handle('ghosts:card:get', async (_event, callId: unknown) => {
    if (typeof callId !== 'string' || callId.length === 0 || callId.length > 128) {
      throwIpcError('INVALID_PARAMS', 'callId must be a non-empty string');
    }
    try {
      return { card: await getGhostCard(callId) };
    } catch (err) {
      log.warn('ghosts:card:get failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { card: null };
    }
  });

  ipcMain.handle('ghosts:card:pending-snapshot', (event) => {
    assertTrustedAppRendererEvent(event);
    const active = cardActionPendingSingleton;
    return currentPendingSnapshot(!!active && isSameGhostMutationOwner(active.owner), active?.tracker);
  });

  ipcMain.handle('ghosts:card:get-remote', pluginCommand(() => undefined, async (event, deviceId: unknown, sessionId: unknown, callId: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const [{ remoteInvoke }, { fetchRemoteGhostCard }] = await Promise.all([
        import('../device-link/index.js'), import('./remoteCardFetch.js'),
      ]);
      requireCurrentPluginInteraction();
      return await fetchRemoteGhostCard(remoteInvoke, deviceId, sessionId, callId);
    } catch (err) {
      log.warn('ghosts:card:get-remote failed', { error: err instanceof Error ? err.message : String(err) });
      return { card: null, failed: true };
    }
  }));

  ipcMain.handle('ghosts:card:remote-mail-attachment', async (event, deviceId: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const [{ uploadRemoteMailAttachment }, { uploadLocalFile, mimeOf }, { withAgentNetMediaTarget }, { readDeviceLinkSettings }] = await Promise.all([
        import('./remoteMailAttachment.js'), import('../device-link/mediaTransfer.desktop.js'),
        import('../device-link/agentNetMediaRouting.js'),
        import('../device-link/settings-store.desktop.js'),
      ]);
      if (typeof deviceId !== 'string' || !/^[a-f0-9]{64}$/.test(deviceId)) throw new Error('INVALID_DEVICE_ID');
      const target = deviceId;
      const assertTarget = () => {
        if (readDeviceLinkSettings().disabledControlDeviceIds.includes(target)) throw new Error('DEVICE_LINK_CONTROL_DISABLED');
      };
      assertTarget();
      const { attachment } = await withAgentNetMediaTarget(target, () => uploadRemoteMailAttachment({
        pick: async () => {
          const result = await dialog.showOpenDialog({ properties: ['openFile'] });
          return result.canceled ? null : result.filePaths[0] ?? null;
        },
        upload: (file, options) => { assertTarget(); return uploadLocalFile(file, { ...options, assertCurrent: assertTarget }); },
        mimeOf,
      }));
      return { ok: true, attachment };
    } catch (err) {
      const code = err instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(err.message) ? err.message : 'UPLOAD_FAILED';
      log.warn('ghosts:card:remote-mail-attachment failed', { error: code });
      return { ok: false, attachment: null };
    }
  });

  registerEmbeddedGhostSessionFocus({
    hostOwnsFocus: sessionFocusDelegated,
    on: (channel, listener) => { ipcMain.on(channel, listener); },
    admit: guardTrustedAppRendererIpcOnEvent,
    record: recordGhostWindowSessionFocus,
    dispatch: noteGhostSessionFocused,
  });

  ipcMain.handle('ghosts:task-archive-status', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !id || id.length > 128) throwIpcError('INVALID_PARAMS', 'Invalid task');
    return readTaskArchiveStatus(id);
  });
  ipcMain.handle('ghosts:card:list-by-session', async (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 128) {
      throwIpcError('INVALID_PARAMS', 'sessionId must be a non-empty string');
    }
    try {
      return { cards: await listGhostCardsBySession(sessionId) };
    } catch (err) {
      log.warn('ghosts:card:list-by-session failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { cards: [] };
    }
  });

  ipcMain.handle('ghosts:card:report-height', async (_event, callId: unknown, height: unknown) => {
    const parsed = parseCardHeightReport(callId, height);
    if (!parsed.ok) {
      throwIpcError('INVALID_PARAMS', parsed.error);
    }
    try {
      await updateGhostCardHeight(parsed.callId, parsed.height);
    } catch (err) {
      log.warn('ghosts:card:report-height failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { ok: true };
  });

  ipcMain.handle(
    'ghosts:card:action', pluginCommand(() => undefined, async (event, callId: unknown, actionId: unknown, prompt?: unknown, formValues?: unknown, formChange?: unknown, modelSelection?: unknown) => {
      assertTrustedAppRendererEvent(event);
      const r = await cardTarget.run({}, () => getGhostCardActionDispatcher().dispatch(callId, actionId, prompt, undefined, formValues, formChange === true, undefined, modelSelection));
      return { ok: r.ok };
    }),
  );

  ipcMain.handle('ghosts:activate-browser', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!mainShellWindows().some(window => window.webContents === event.sender))
      throwIpcError('PERMISSION_DENIED', 'Use the main window to choose a browser plugin');
    if (typeof id !== 'string' || !isGhostInstanceId(id))
      throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    requireGhostAvailableForActiveSession(id);
    const owner = captureGhostMutationOwner();
    return { ok: await getGhostBrowserExtensionSlot().activate(id, () => {
      if (!isSameGhostMutationOwner(owner) || !mainShellWindows().some(window => window.webContents === event.sender))
        throw new Error('BROWSER_ACTIVATION_STALE');
      assertTrustedAppRendererEvent(event);
      requireGhostAvailableForActiveSession(id);
    }) };
  });

  ipcMain.handle('ghosts:open-retirement', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isValidGhostId(id))
      throwIpcError('INVALID_PARAMS', 'Invalid plugin id');
    return runImmediatePluginInteraction(captureInteraction(event.sender, id), () => {
      requireGhostAvailableForActiveSession(id);
      if (
        !getGhostManager()
          .list()
          .some((ghost) => ghost.manifest.id === id && ghost.retirement)
      ) {
        throwIpcError('NOT_FOUND', 'Retired plugin is not installed');
      }
      const windows = mainShellWindows();
      const target = windows.find((window) => window.isFocused()) ?? windows[0];
      if (!target) throwIpcError('PRECONDITION_FAILED', 'Main window is unavailable');
      target.webContents.send('ghosts:retirement-open', id);
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
      return { ok: true };
    });
  });

  ipcMain.handle('ghosts:acknowledge-retirement', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isPluginInstanceKey(id))
      throwIpcError('INVALID_PARAMS', 'Invalid plugin id');
    return runImmediatePluginInteraction(captureInteraction(event.sender, id), () => {
      requireGhostAvailableForActiveSession(id);
      try {
        getGhostManager().acknowledgeRetirement(id);
      } catch (error) {
        throwIpcError('INTERNAL', error instanceof Error ? error.message : String(error));
      }
      return { ok: true };
    });
  });

  const displayList = createGhostDisplayListHandler({
    scopeKey: activeOwnerScopeKey,
    isBoundaryPending: isAppSessionBoundaryPending,
    list: () => {
      const visible = availableGhosts();
      let ledgerLookup: GhostLedgerLookup | undefined;
      try {
        ledgerLookup = getPluginMarketLedger().createReadOnlyLookup();
      } catch {
        ledgerLookup = undefined;
      }
      let byokDirectory: ReturnType<typeof readByokPluginDirectory> | undefined;
      try {
        byokDirectory = readByokPluginDirectory();
      } catch {
        byokDirectory = undefined;
      }
      const timestampsById = readGhostActivityTimestampsById(visible, undefined, ledgerLookup);
      const batch = { ledgerLookup, byokDirectory };
      return visible.map((ghost) =>
        projectGhostForRenderer(ghost, timestampsById.get(installedGhostStoragePart(ghost)), batch),
      );
    },
    isScanComplete: () => getGhostManager().isInstallationScanComplete(),
    warn: () => log.warn('plugin display roster scan unavailable; retaining last owner projection'),
  });
  ipcMain.on('ghosts:list', (event) => {
    event.returnValue = displayList();
  });
  ipcMain.handle(GHOST_COMPOSER_LIST_CHANNEL, withGhostComposerHostRead(createGhostComposerListHandler({
    list: availableGhosts,
    disabledIds: listDisabledGhostIdsForWorkdir,
    order: readGhostComposerOrderHints,
  }), getHostComposerRead));
  ipcMain.on('ghosts:recommendations', (event) => {
    const empty = { ownerId: null, sources: [], recentIds: [], newlyInstalledId: null };
    if (!isTrustedAppRendererEvent(event)) {
      event.returnValue = empty;
      return;
    }
    try {
      const ghosts = availableGhosts();
      event.returnValue = buildGhostRecommendationSnapshot(
        getActiveAppSession().dataOwnerId,
        ghosts,
        readGhostRecommendationEntries(),
        loadGhostRecentIds(),
        readMarketGhostUpdatedAtById(ghosts),
      );
    } catch {
      log.warn('ghost recommendation snapshot unavailable');
      event.returnValue = empty;
    }
  });

  ipcMain.on('ghosts:recent-usage', (event) => {
    try {
      event.returnValue = { ids: loadGhostRecentIds() };
    } catch (error) {
      log.warn('ghost recent usage 读取失败', {
        error: error instanceof Error ? error.message : String(error),
      });
      event.returnValue = { ids: [] };
    }
  });
  ipcMain.handle('ghosts:mark-used', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) {
      throwIpcError('INVALID_PARAMS', 'id must be a valid Ghost id');
    }
    if (!findGhostForInstanceId(id)) {
      throwIpcError('NOT_FOUND', `意识 ${id} 未安装`);
    }
    try {
      consumeGhostRecommendationPriority(id);
    } catch {
      log.warn('ghost recommendation priority cleanup unavailable', { id });
    }
    try {
      const ids = markGhostRecentlyUsed(id);
      broadcastGhostRecentUsageChanged(ids);
      return { ids };
    } catch (error) {
      log.warn('ghost recent usage 写入失败', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ids: [] };
    }
  });

  ipcMain.on('ghosts:unread', (event) => {
    event.returnValue = { entries: isTrustedAppRendererEvent(event) ? visibleGhostUnread() : [] };
  });

  ipcMain.handle('ghosts:clear-unread', (event, id: unknown, seenAt: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) {
      throwIpcError('INVALID_PARAMS', 'id must be a valid Ghost id');
    }
    if (seenAt !== undefined && (typeof seenAt !== 'number' || !Number.isFinite(seenAt))) {
      throwIpcError('INVALID_PARAMS', 'seenAt must be a finite number when provided');
    }
    extinguishGhostUnread(id, seenAt as number | undefined);
    return { ok: true };
  });

  ipcMain.handle('ghosts:reusable-accounts', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    requireGhostAvailableForActiveSession(id);
    const ghost = findGhostForInstanceId(id);
    if (!ghost) throwIpcError('NOT_FOUND', 'Plugin not found');
    return listReusableAccounts(id, ghost, getGhostSavedCredentialManager, getGhostOauthAccountManager);
  });
  ipcMain.handle('ghosts:reuse-account', async (event, id: unknown, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id) || !payload || typeof payload !== 'object' || Array.isArray(payload)) throwIpcError('INVALID_PARAMS', 'Invalid account reuse request');
    requireGhostAvailableForActiveSession(id);
    const request = payload as Record<string, unknown>;
    const ghost = findGhostForInstanceId(id);
    const secret = ghost?.manifest.network?.secrets?.find(item => item.key === request.secretKey);
    if (!ghost || !secret) throwIpcError('NOT_FOUND', 'Credential declaration not found');
    if (isReusableSavedSecret(secret)) {
      const manager = getGhostSavedCredentialManager();
      if (request.kind === 'disconnect' && typeof request.accountId === 'string') {
        return withActiveOwnerGhostOauthMutationLock(id, () => {
          const result = manager.disconnect(id, secret.key, request.accountId as string);
          if (result.ok) getGhostSetupChangeBus().emit(id, { source: 'secret', ref: secret.key });
          return result;
        });
      }
      const source = request.source as Record<string, unknown> | null;
      if (request.kind !== 'connect' || !source || typeof source !== 'object' || Array.isArray(source) ||
          (source.kind !== 'secret' && source.kind !== 'connection') ||
          !['instanceKey', 'secretKey', 'accountId'].every(key => typeof source[key] === 'string' && source[key].length > 0 && source[key].length <= 512)) throwIpcError('INVALID_PARAMS', 'Invalid saved credential reference');
      if (!ghost.enabled || ghost.approval?.state !== 'approved') throwIpcError('PERMISSION_DENIED', 'Plugin is not enabled and approved');
      const result = await manager.reuse(id, secret.key, { kind: source.kind,
        instanceKey: source.instanceKey as string, secretKey: source.secretKey as string, accountId: source.accountId as string });
      if (result.ok) getGhostSetupChangeBus().emit(id, { source: 'secret', ref: secret.key });
      return result;
    }
    if (secret.source !== 'oauth' || !secret.oauth) throwIpcError('NOT_FOUND', 'OAuth declaration not found');
    const manager = getGhostOauthAccountManager();
    if (request.kind === 'disconnect' && typeof request.accountId === 'string') {
      return withActiveOwnerGhostOauthMutationLock(id, () => {
        const currentSecret = findGhostForInstanceId(id)?.manifest.network?.secrets?.find(item => item.source === 'oauth' && item.key === secret.key);
        if (!currentSecret?.oauth || !manager.listAccounts(id, secret.key, currentSecret.oauth).some(account => account.id === request.accountId && account.reused)) throwIpcError('NOT_FOUND', 'Reused account not found');
        if (!manager.disconnectAccount(id, secret.key, request.accountId as string)) return { ok: false, error: 'VAULT_WRITE_FAILED' };
        getGhostSetupChangeBus().emit(id, { source: 'oauth', ref: secret.key });
        return { ok: true };
      });
    }
    const source = request.source as Record<string, unknown> | null;
    if (request.kind !== 'connect' || !source || typeof source !== 'object' || Array.isArray(source) ||
        !['instanceKey', 'secretKey', 'accountId'].every(key => typeof source[key] === 'string' && source[key].length > 0 && source[key].length <= 512)) throwIpcError('INVALID_PARAMS', 'Invalid account reference');
    if (!ghost.enabled || ghost.approval?.state !== 'approved') throwIpcError('PERMISSION_DENIED', 'Plugin is not enabled and approved');
    const result = await manager.reuseAccount(id, secret.key, secret.oauth, {
      instanceKey: source.instanceKey as string, secretKey: source.secretKey as string, accountId: source.accountId as string,
    });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  });
  ipcMain.handle('ghosts:setup-status', (_event, id: unknown) =>
    handleGhostSetupStatusRequest({
      id,
      getRuntimeManifest: (ghostId) => {
        const ghost = findGhostForInstanceId(ghostId);
        return ghost ? ghost.manifest : null;
      },
      probesFor: (runtimeManifest) => {
        const ghost = findGhostForInstanceId(typeof id === 'string' ? id : runtimeManifest.id);
        const ghostId = ghost ? installedGhostStoragePart(ghost) : runtimeManifest.id;
        const oauthManager = getGhostOauthAccountManager();
        const connectionManager = getGhostConnectionManager();
        let kvSnapshot: Record<string, unknown> | null = null;
        return {
          secretSaved: (key) => ghostSecretSaved(ghostId, key),
          oauthStatus: (key) => {
            const decl = runtimeManifest.network?.secrets?.find((s) => s.key === key)?.oauth;
            const accounts = oauthManager.listAccounts(ghostId, key);
            return {
              clientConfigured: oauthManager.clientConfigured(ghostId, key, decl),
              connected: accounts.filter((a) => a.status === 'connected').length,
              expired: accounts.filter((a) => a.status === 'expired').length,
            };
          },
          connectionCount: (key) => connectionManager.count(ghostId, key),
          kvValue: (key) => {
            if (kvSnapshot === null) kvSnapshot = ghostKv.readStrict(ghostId);
            return kvSnapshot[key];
          },
        };
      },
    }),
  );

  registerPluginInteraction(() => undefined, ipcMain => {
  ipcMain.handle('ghosts:resolve-panel-media', async (_event, uri: unknown, purpose: unknown, instanceId: unknown, sourceToken: unknown) => {
    if (typeof uri !== 'string') throwIpcError('INVALID_PARAMS', 'uri must be a string');
    if (instanceId !== undefined && (typeof instanceId !== 'string' || !isGhostInstanceId(instanceId))) {
      throwIpcError('INVALID_PARAMS', 'instanceId must be a valid Plugin instance');
    }
    const handoverTarget = sourceToken === undefined ? null : resolveGhostMediaHandoverTarget(sourceToken, uri);
    if (sourceToken !== undefined && (!handoverTarget || purpose === 'menu' ||
        (instanceId !== undefined && instanceId !== handoverTarget.instanceId))) {
      throwIpcError('NOT_FOUND', '媒体拖拽来源已失效，请从当前插件面板重新拖拽');
    }
    const requestedInstanceId = handoverTarget?.instanceId ?? instanceId;
    const parsed = parseGhostPanelMediaUrl(uri);
    const ghost = requestedInstanceId === undefined
      ? parsed ? findAvailableGhostForAuthorization(parsed.ghostId) : null
      : findGhostForInstanceId(requestedInstanceId as string);
    if (!ghost) throwIpcError('NOT_FOUND', '目标插件实例已变化，请刷新后重试');
    const expectedTarget = ghostInstallMutationTargetFor(installedGhostStoragePart(ghost));
    if (expectedTarget === null) throwIpcError('NOT_FOUND', '目标插件实例暂不可用，请稍后重试');
    const resolved = await resolveGhostPanelMedia(uri, purpose === 'menu' ? 'menu' : 'attach', {
      ghostCanRead: (hash, ghostId) => ledger.ghostCanRead(hash, ghostId),
      getBlobInfo: (hash) => ledger.getBlobInfo(hash),
      blobUrl: (hash, ext) => blobStore.blobUrl(hash, ext),
      blobAbsPath: (hash, ext) => blobStore.resolveHashRef(hash, ext).absPath,
      statSize: (absPath) => fs.promises.stat(absPath).then((s) => s.size),
    }, { ghostId: ghost.manifest.id, instanceId: installedGhostStoragePart(ghost) });
    if (!resolved) throwIpcError('NOT_FOUND', '不是本意识名下的可用媒体');
    if (ghostInstallMutationTargetFor(installedGhostStoragePart(ghost)) !== expectedTarget ||
        (sourceToken !== undefined && !resolveGhostMediaHandoverTarget(sourceToken, uri))) {
      throwIpcError('NOT_FOUND', '媒体来源已变化，请从当前插件面板重试');
    }
    return resolved;
  });
  });

  ipcMain.on('ghosts:workdir-prefs', (event, workdir: unknown) => {
    event.returnValue = {
      disabled: typeof workdir === 'string' ? listDisabledGhostIdsForWorkdir(workdir) : [],
      workdirKey: typeof workdir === 'string' ? normalizeWorkdirKey(workdir) : '',
    };
  });
  ipcMain.handle('ghosts:workdir-prefs', (event, workdir: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof workdir !== 'string') throwIpcError('INVALID_PARAMS', 'workdir must be a string');
    return { disabled: listDisabledGhostIdsForWorkdir(workdir), workdirKey: normalizeWorkdirKey(workdir) };
  });
  ipcMain.handle(
    'ghosts:workdir-prefs:set',
    (_event, workdir: unknown, ghostId: unknown, disabled: unknown) => {
      if (typeof workdir !== 'string' || workdir.trim().length === 0) {
        throwIpcError('INVALID_PARAMS', 'workdir must be a non-empty string');
      }
      if (typeof ghostId !== 'string' || ghostId.trim().length === 0) {
        throwIpcError('INVALID_PARAMS', 'ghostId must be a non-empty string');
      }
      if (typeof disabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'disabled must be a boolean');
      }
      const target = findGhostForInstanceId(ghostId);
      const storedId = target ? installedGhostStoragePart(target) : ghostId;
      return { disabled: setGhostWorkdirDisabledAndNotify(workdir, storedId, disabled) };
    },
  );

  ipcMain.on('ghosts:errand-prefs', (event, ghostId: unknown) => {
    event.returnValue = {
      config: typeof ghostId === 'string' ? readPluginTaskConfig(ghostId) : {},
      auxiliaryModelLabel: getEffectiveAuxiliaryModelLabel(),
    };
  });
  ipcMain.handle('ghosts:errand-prefs:set', async (event, ghostId: unknown, config: unknown) => {
    const leaveWriter = desktopTaskWriter.enter();
    try {
      assertTrustedAppRendererEvent(event);
      const owner = captureGhostMutationOwner();
      if (typeof ghostId !== 'string' || ghostId.trim().length === 0) {
        throwIpcError('INVALID_PARAMS', 'ghostId must be a non-empty string');
      }
      if (config !== null && (typeof config !== 'object' || Array.isArray(config))) {
        throwIpcError('INVALID_PARAMS', 'config must be an object or null');
      }
      try { await validatePluginTaskConfig(config); }
      catch (error) { throwIpcError('INVALID_PARAMS', error instanceof Error ? error.message : '任务配置不可用'); }
      const release = beginGhostMutation(owner);
      try {
        const ghost = findGhostForInstanceId(ghostId);
        if (!ghost) throwIpcError('NOT_FOUND', '插件实例已变化，请刷新后重试');
        return { config: writePluginTaskConfig(installedGhostStoragePart(ghost), config) };
      }
      finally { release(); }
    } finally { leaveWriter(); }
  });

  ipcMain.handle('ghosts:file-opener:get', (event, ghostId: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof ghostId !== 'string' || ghostId.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'ghostId must be a non-empty string');
    }
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost?.approvedFileOpenerExtensions?.length) return { declared: false, enabled: false };
    return { declared: true, enabled: isPluginFileOpenerEnabled(installedGhostStoragePart(ghost)) };
  });
  ipcMain.handle('ghosts:file-opener:set', async (event, ghostId: unknown, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    const owner = captureGhostMutationOwner();
    if (typeof ghostId !== 'string' || ghostId.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'ghostId must be a non-empty string');
    }
    if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
    const release = beginGhostMutation(owner);
    try {
      const ghost = findGhostForInstanceId(ghostId);
      if (!ghost?.approvedFileOpenerExtensions?.length) throwIpcError('NOT_FOUND', '插件实例已变化，请刷新后重试');
      const storagePart = installedGhostStoragePart(ghost);
      const assertWritable = () => {
        if (!isSameGhostMutationOwner(owner)) throwIpcError('OWNER_CHANGED', 'Active account changed');
        const current = findGhostForInstanceId(ghostId);
        if (!current?.approvedFileOpenerExtensions?.length || installedGhostStoragePart(current) !== storagePart) {
          throwIpcError('NOT_FOUND', '插件实例已变化，请刷新后重试');
        }
      };
      await setPluginFileOpenerEnabled(storagePart, enabled, assertWritable);
      assertWritable();
      return { declared: true, enabled };
    } finally {
      release();
    }
  });

  const packageInspection = (owner: ActiveAppSession) => ({
    manager,
    reject: throwInstallError,
    assertOwner() {
      if (!ghostOwnerScope.isStable(owner)) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    },
    validateManifest(manifest: GhostManifest) {
      rejectReservedGhostId(manifest.id);
      rejectBrokerWithoutDeclaredRedirectPort(manifest);
    },
  });

  const installLocalFile = async (
    sender: Parameters<typeof createWindowGhostInstallConsentPrompt>[0],
    mutationOwner: ActiveAppSession,
    lizFilePath: unknown,
    opts: unknown,
    releaseTarget?: { pluginId: string; version: string; repository: string },
  ) => {
    if (typeof lizFilePath !== 'string' || lizFilePath.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'lizFilePath must be a non-empty string');
    }
    const installOpts = opts as
      | {
          enable?: unknown;
          expectedPackageSha256?: unknown;
        }
      | undefined;
    const expectedPackageSha256 = installOpts?.expectedPackageSha256;
    if (
      typeof expectedPackageSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(expectedPackageSha256)
    ) {
      throwIpcError('INVALID_PARAMS', 'expectedPackageSha256 must come from ghosts:inspect');
    }
    const probe = await inspectLocalPluginInstall(packageInspection(mutationOwner), lizFilePath, expectedPackageSha256, releaseTarget);
    rejectReservedGhostId(probe.manifest.id);
    rejectBrokerWithoutDeclaredRedirectPort(probe.manifest);
    rejectUnauthorizedTokenBroker(probe.manifest, { namespace: LOCAL_PLUGIN_NAMESPACE });
    const existing = findInstalledGhostForDeliveryTarget(manager.list(), { ghostId: probe.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE });
    if (releaseTarget && existing) throwIpcError('ALREADY_EXISTS', 'Update the plugin from its settings');
    const consent = await obtainGhostInstallConsent(
      {
        mode: 'prompt',
        prompt: createWindowGhostInstallConsentPrompt(sender),
        initiator: 'user',
        origin: 'local-file',
        trust: probe.trust.level,
        target: ghostInstallTargetContext(manager.list(), probe.manifest.id, LOCAL_PLUGIN_NAMESPACE, undefined, false),
      },
      existing,
      probe.manifest,
      probe.packageSha256,
    );
    const enable = installOpts?.enable === true;
    const releaseMutation = beginGhostMutation(mutationOwner);
    try {
      return {
        ghost: await installAndDock(manager, lizFilePath, {
          ghostId: probe.manifest.id,
          enable,
          expectedPackageSha256,
          consent: { decision: consent, manifest: probe.manifest },
          namespace: LOCAL_PLUGIN_NAMESPACE,
        }).then((ghost) => {
          if (isSameGhostMutationOwner(mutationOwner)) {
            try {
              markGhostRecommendationInstalled(installedGhostStoragePart(ghost));
            } catch {
              log.warn('ghost recommendation install history unavailable');
            }
            try {
              broadcastGhostsChanged(manager.list(), false, { projectionOnly: true });
            } catch {
              log.warn('failed to refresh plugin list after local installation');
            }
          }
          return ghost;
        }),
      };
    } finally {
      releaseMutation();
    }
  };

  ipcMain.handle('ghosts:install', (event, lizFilePath: unknown, opts: unknown) => {
    assertTrustedAppRendererEvent(event);
    return installLocalFile(event.sender, captureGhostMutationOwner(), lizFilePath, opts);
  });

  const githubReleaseInstalls = new Set<string>();
  ipcMain.handle('ghosts:install-github-release', async (event, action: unknown, url: unknown, requestId: unknown): Promise<GithubPluginReleaseInstallResult | boolean> => {
    assertTrustedAppRendererEvent(event);
    const owner = captureGhostMutationOwner();
    if (action === 'sign-in') return openGithubSignIn();
    return installGithubPluginRelease(action, url, requestId, {
      fetch: outboundFetch as typeof fetch, readToken: readLocalGithubToken,
      current: () => ghostOwnerScope.isStable(owner), ownerKey: activeOwnerScopeKey,
      tempRoot: () => app.getPath('temp'), pending: githubReleaseInstalls,
      install: (file, options, target) => installLocalFile(event.sender, owner, file, options, target),
      captureProgress() {
        const stamp = getGhostOwnerPushStamp();
        return (id, progress) => {
          if (!event.sender.isDestroyed()) sendGhostContentsPush(event.sender, GITHUB_PLUGIN_RELEASE_PROGRESS_CHANNEL, { instanceId: id, progress }, stamp);
        };
      },
    });
  });

  const updateLocalFile = async (
    sender: Parameters<typeof createWindowGhostInstallConsentPrompt>[0],
    mutationOwner: ActiveAppSession,
    lizFilePath: unknown,
    opts: unknown,
    releaseTarget?: { pluginId: string; version: string; repository: string },
  ) => {
    if (typeof lizFilePath !== 'string' || lizFilePath.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'lizFilePath must be a non-empty string');
    }
    const updateOptions = opts as
      | {
          expectedPackageSha256?: unknown;
          expectedInstalledApproval?: unknown;
          expectedInstalledInstanceId?: unknown;
          alwaysConfirm?: unknown;
        }
      | undefined;
    const expectedPackageSha256 = updateOptions?.expectedPackageSha256;
    const expectedInstalledApproval = updateOptions?.expectedInstalledApproval;
    const expectedInstalledInstanceId = updateOptions?.expectedInstalledInstanceId;
    if (
      typeof expectedPackageSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(expectedPackageSha256)
    ) {
      throwIpcError('INVALID_PARAMS', 'expectedPackageSha256 must come from ghosts:inspect');
    }
    if (!isGhostInstallApprovalToken(expectedInstalledApproval)) {
      throwIpcError('INVALID_PARAMS', 'expectedInstalledApproval must come from ghosts:list');
    }
    if (typeof expectedInstalledInstanceId !== 'string') {
      throwIpcError('INVALID_PARAMS', 'expectedInstalledInstanceId must come from ghosts:list');
    }
    const { inspected, existingForUpdate } = await inspectLocalPluginUpdate(packageInspection(mutationOwner), lizFilePath,
      expectedPackageSha256, expectedInstalledApproval, expectedInstalledInstanceId, releaseTarget);
    const previousReceipt = releaseTarget && existingForUpdate.approval.state === 'approved'
      ? manager.readApprovedInstallReceipt(expectedInstalledInstanceId, existingForUpdate.approval.revision)
      : null;
    const installOrigin = previousReceipt?.installOrigin === 'agent-forge' ? 'agent-forge' : undefined;
    const updateSource = readLocalGhostUpdateSource(manager, existingForUpdate, inspected, installOrigin);
    if (releaseTarget && updateSource.sourceChanged) {
      throwIpcError('PRECONDITION_FAILED', 'GitHub release cannot replace the existing installation source');
    }
    rejectUnauthorizedTokenBroker(inspected.canonicalManifest, updateSource.authorizationOverrides);
    const consent = await obtainGhostInstallConsent(
      {
        mode: 'prompt',
        prompt: createWindowGhostInstallConsentPrompt(sender),
        initiator: 'user',
        origin: 'local-file',
        trust: inspected.trust.level,
        force: updateSource.sourceChanged || updateOptions?.alwaysConfirm === true,
        target: ghostInstallTargetContext(manager.list(), inspected.manifest.id, existingForUpdate.namespace ?? null, existingForUpdate, updateSource.sourceChanged),
      },
      existingForUpdate,
      inspected.manifest,
      inspected.packageSha256,
    );
    const releaseMutation = beginGhostMutation(mutationOwner);
    try {
      return {
        ghost: await withGhostInstallLock(inspected.manifest.id, () =>
          updateLocalGhostPackageLocked(
            manager,
            lizFilePath,
            inspected,
            expectedPackageSha256,
            expectedInstalledApproval,
            expectedInstalledInstanceId,
            consent,
            installOrigin,
            undefined,
            updateSource.sourceChanged,
          ),
        ),
      };
    } finally {
      releaseMutation();
    }
  };
  ipcMain.handle('ghosts:update', async (event, lizFilePath: unknown, opts: unknown) => {
    assertTrustedAppRendererEvent(event);
    return updateLocalFile(event.sender, captureGhostMutationOwner(), lizFilePath, opts);
  });

  const githubReleaseUpdates = new Set<string>();
  ipcMain.handle('ghosts:github-release', async (event, action: unknown, instanceId: unknown, expectedAssetId?: unknown) => {
    assertTrustedAppRendererEvent(event);
    const owner = captureGhostMutationOwner();
    const target = typeof instanceId === 'string'
      ? manager.findInstalledInstance(instanceId) ?? findInstalledGhostByInstanceId(await manager.listAsync(), instanceId)
      : null;
    const repository = target && getGhostGithubReleaseRepository(target.manifest);
    if (!target || !repository || target.namespace !== LOCAL_PLUGIN_NAMESPACE ||
        target.namespaceState !== 'confirmed') {
      throwIpcError('PRECONDITION_FAILED', 'Local plugin with a GitHub release source not found');
    }
    if (action !== 'check' && action !== 'update' && action !== 'sign-in') {
      throwIpcError('INVALID_PARAMS', 'Unknown release action');
    }
    if (action === 'update' && (typeof expectedAssetId !== 'number' ||
        !Number.isSafeInteger(expectedAssetId) || expectedAssetId <= 0)) {
      throwIpcError('INVALID_PARAMS', 'Select a checked GitHub release first');
    }
    if (!ghostOwnerScope.isStable(owner)) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    if (action === 'sign-in') return openGithubSignIn();
    const token = await readLocalGithubToken();
    const { check, authenticated } = await checkGithubPluginRelease(
      outboundFetch as typeof fetch, token, repository, target.manifest.id, target.manifest.version,
    );
    if (!ghostOwnerScope.isStable(owner)) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    if (action === 'check' || typeof expectedAssetId !== 'number') return check;
    const instance = installedGhostStoragePart(target);
    const approval = ghostInstallApprovalToken(target.approval);
    const ownerStamp = getGhostOwnerPushStamp();
    return installCheckedGithubPluginRelease({
      check,
      expectedAssetId,
      pending: githubReleaseUpdates,
      updateKey: JSON.stringify([activeOwnerScopeKey(), instance]),
      tempRoot: app.getPath('temp'),
      isCurrentOwner: () => ghostOwnerScope.isStable(owner),
      emit(progress) {
        if (!event.sender.isDestroyed() && ghostOwnerScope.isStable(owner)) {
          sendGhostContentsPush(event.sender, GITHUB_PLUGIN_RELEASE_PROGRESS_CHANNEL, { instanceId: instance, progress }, ownerStamp);
        }
      },
      download: (file, release, callbacks) => downloadGithubPluginRelease(
        outboundFetch as typeof fetch, authenticated ? token : null, repository,
        { ...release, pluginId: target.manifest.id }, file, callbacks,
      ),
      async install(file, release) {
        const updated = await updateLocalFile(event.sender, owner, file, {
          expectedPackageSha256: release.sha256,
          expectedInstalledApproval: approval,
          expectedInstalledInstanceId: instance,
        }, { pluginId: target.manifest.id, version: release.version, repository });
        return updated.ghost.manifest.version;
      },
    });
  });

  ipcMain.handle('ghosts:pick-file', async (event) => {
    assertTrustedAppRendererEvent(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts = {
      filters: [{ name: 'Cindy Ghost', extensions: ['cindy'] }],
      properties: ['openFile' as const],
    };
    const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (picked.canceled || picked.filePaths.length === 0) return { canceled: true };
    return { filePath: picked.filePaths[0] };
  });

  ipcMain.handle('ghosts:take-pending-install', (event) => {
    assertTrustedAppRendererEvent(event);
    return peekPendingCindyInstall(event.sender.id);
  });

  registerPluginInteraction(() => undefined, ipcMain => {
  ipcMain.handle('ghosts:inspect', async (event, lizFilePath: unknown, opts: unknown) => {
    assertTrustedAppRendererEvent(event);
    const inspectionOwner = captureGhostMutationOwner();
    if (typeof lizFilePath !== 'string' || lizFilePath.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'lizFilePath must be a non-empty string');
    }
    const result = await manager.inspect(lizFilePath);
    if ('rejection' in result) throwInstallError(result.rejection);
    if (!ghostOwnerScope.isStable(inspectionOwner)) {
      throwIpcError('PRECONDITION_FAILED', '账号已切换，请重新检查插件');
    }
    let target: InstalledGhost | undefined;
    if (opts !== undefined) {
      const options = opts as {
        expectedInstalledInstanceId?: unknown;
        expectedInstalledApproval?: unknown;
      } | null;
      if (!options || typeof options !== 'object' ||
          typeof options.expectedInstalledInstanceId !== 'string' ||
          !isGhostInstanceId(options.expectedInstalledInstanceId) ||
          !isGhostInstallApprovalToken(options.expectedInstalledApproval)) {
        throwIpcError('INVALID_PARAMS', 'inspect target must come from ghosts:list');
      }
      target = findInstalledGhostForLocalUpdate(
        manager.list(), result.manifest.id,
        options.expectedInstalledInstanceId, options.expectedInstalledApproval,
      );
      if (!target) throwIpcError('PRECONDITION_FAILED', '目标插件实例已变化，请刷新后重试');
    }
    rejectReservedGhostId(result.manifest.id);
    rejectBrokerWithoutDeclaredRedirectPort(result.manifest);
    rejectUnauthorizedTokenBroker(result.canonicalManifest, target
      ? readLocalGhostUpdateSource(manager, target, result).authorizationOverrides
      : { namespace: 'local' });
    return {
      manifest: result.manifest,
      trust: result.trust,
      packageSha256: result.packageSha256,
      unsupportedSlots: result.unsupportedLegacySlots,
      ...(result.iconDataUrl !== undefined ? { iconDataUrl: result.iconDataUrl } : {}),
    };
  });
  });

  ipcMain.handle('ghosts:uninstall', async (event, id: unknown, target?: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || id.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    }
    await uninstallGhostAndCleanup(id, { confirmed: readConfirmedGhostUninstall(target) });
    return { ok: true };
  });

  ipcMain.handle('ghosts:export', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    const exportOwner = captureGhostMutationOwner();
    const exportedGhost = typeof id === 'string'
      ? findInstalledGhostByInstanceId(manager.list(), id) : undefined;
    const exportedInstanceId = exportedGhost ? installedGhostStoragePart(exportedGhost) : null;
    const exportedApproval = exportedGhost ? ghostInstallApprovalToken(exportedGhost.approval) : null;
    let exportedPackageSha256: string | null = null;
    if (typeof id === 'string') rejectReservedGhostId(id);
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await exportGhostPackage(id, {
      listInstalled: () => exportedGhost ? [exportedGhost] : [],
      showSaveDialog: (opts) =>
        win ? dialog.showSaveDialog(win, opts) : dialog.showSaveDialog(opts),
      getDownloadsDir: () => app.getPath('downloads'),
      fileTypeLabel: t('settings.ghosts.detail.exportFileType'),
      writeFile: async (filePath, data) => {
        exportedPackageSha256 = createHash('sha256').update(data).digest('hex');
        await fs.promises.writeFile(filePath, data);
      },
      inspectPackage: async (filePath) => {
        const probe = await manager.inspect(filePath, 'stored-release');
        if ('rejection' in probe) return false;
        if (!ghostOwnerScope.isStable(exportOwner) || !exportedGhost ||
            exportedInstanceId === null || exportedApproval === null ||
            probe.packageSha256 !== exportedPackageSha256 ||
            probe.manifest.id !== exportedGhost.manifest.id ||
            probe.manifest.version !== exportedGhost.manifest.version) return false;
        const current = findInstalledGhostForLocalUpdate(
          manager.list(), exportedGhost.manifest.id, exportedInstanceId, exportedApproval,
        );
        if (!current || current.dir !== exportedGhost.dir) return false;
        const brokerSlugs = [...new Set(
          (probe.manifest.network?.secrets ?? [])
            .map((s) => s.oauth?.tokenBroker)
            .filter((slug): slug is string => slug !== undefined),
        )];
        if (brokerSlugs.length > 0 && (current.approval.state !== 'approved' ||
            !brokerSlugs.every((slug) => isGhostTokenBrokerAuthorized(exportedInstanceId, 'runtime', undefined, slug)))) {
          return false;
        }
        if (probe.manifest.command === undefined) return true;
        return !findConflictingGhostCommand(manager.list(), probe.manifest.command, {
          incomingNamespace: current && hasDeliveryNamespace(current) ? current.namespace : null,
          exemptPhysicalRelId: current ? installedGhostPhysicalRelId(current) : undefined,
        });
      },
    });
    switch (result.status) {
      case 'saved':
        log.info('ghost exported', { id: String(id) });
        return { status: 'saved' as const, savedPath: result.savedPath };
      case 'canceled':
        return { status: 'canceled' as const };
      case 'invalid_id':
        return throwIpcError('INVALID_PARAMS', 'id must be a valid Ghost id');
      case 'not_installed':
        return throwIpcError('NOT_FOUND', `意识 ${String(id)} 未安装`);
      case 'error':
        return throwIpcError('INTERNAL', `导出插件失败(${result.code})`);
    }
  });

  ipcMain.on('ghosts:builtin-status', (event) => {
    try {
      event.returnValue = {
        builtinIds: listBuiltinSeedIds(builtinSeedRootDirs()).filter(
          isGhostAvailableForActiveSession,
        ),
        enterpriseIds: listEnterpriseSeedIds(builtinSeedRootDirs(), log).filter(
          isGhostAvailableForActiveSession,
        ),
        restorable: listRestorableBuiltinGhosts({
          seedRootDirs: builtinSeedRootDirs(),
          repoRootDir: brainRootDir(),
          identity: currentProvisionIdentity(),
          log,
        }).filter((ghost) => isGhostAvailableForActiveSession(ghost.id)),
      };
    } catch (err) {
      log.warn('ghosts:builtin-status failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      event.returnValue = { builtinIds: [], enterpriseIds: [], restorable: [] };
    }
  });

  ipcMain.handle('ghosts:restore-builtin', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    return restoreBuiltinPlugin(id, {
      assertAvailable: requireGhostAvailableForActiveSession,
      seedRoots: builtinSeedRootDirs,
      installationRoot: brainRootDir,
      log,
      begin() {
        const owner = captureGhostMutationOwner();
        const release = beginGhostMutation(owner);
        return { release, assertCurrent() {
          if (!isSameAppSession(owner, getActiveAppSession())) throw new Error('账号已切换，已取消本次 Plugin 操作');
        } };
      },
      async reconcile() {
        void scheduleBuiltinReconcile('restore');
        await builtinReconcileChain;
      },
    });
  });

  ipcMain.handle('ghosts:request-ui-approval', pluginCommand((_e, id) => typeof id === 'string' ? id : undefined, async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !id.trim()) throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    requireGhostAvailableForActiveSession(id);
    return requestPluginUiApproval(id, event.sender, true);
  }));
  ipcMain.handle('ghosts:ui-prompts', event => {
    assertTrustedAppRendererEvent(event);
    return listGhostUiPrompts(getGhostManager().list(), pluginUiPromptSuppressed);
  });
  ipcMain.handle('ghosts:defer-ui-prompt', (event, id: unknown, version: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string') throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    const ghost = findInstalledGhostByInstanceId(availableGhostsIn(getGhostManager, { readOnly: true }), id);
    if (ghost?.approval.state === 'approved' && ghost.manifest.version === version) {
      deferPluginUiPrompt(installedGhostStoragePart(ghost), ghost.manifest.version);
      sendGhostTrustedWindowPush(GHOST_UI_PROMPTS_CHANGED, {});
      if (!hostClientMode) notifyMobilePluginsChanged();
    }
  });

  ipcMain.handle('ghosts:control-points:get', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !id.trim()) throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    requireGhostAvailableForActiveSession(id);
    return ghostControlPointInfo(id).filter((point) => point.declared);
  });

  ipcMain.handle('ghosts:start-task:route', async (event, pluginId: unknown, data: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof pluginId !== 'string' || !pluginId.trim()) throwIpcError('INVALID_PARAMS', 'pluginId must be a non-empty string');
    const d = (data ?? {}) as Record<string, unknown>;
    const route = d.route as Record<string, unknown> | undefined;
    if (typeof d.modelId !== 'string' || !d.modelId || typeof d.text !== 'string' || !route || typeof route.model !== 'string' || typeof route.providerId !== 'string'
      || (route.agentKind !== 'cc' && route.agentKind !== 'codex' && route.agentKind !== 'pi')) {
      throwIpcError('INVALID_PARAMS', 'invalid new task data');
    }
    return routeGhostNewTask(pluginId, {
      modelId: d.modelId,
      text: d.text.slice(0, 20_000),
      attachmentCount: typeof d.attachmentCount === 'number' && d.attachmentCount >= 0 ? Math.floor(d.attachmentCount) : 0,
      route: {
        agentKind: route.agentKind,
        model: route.model,
        providerId: route.providerId,
        ...(typeof route.effort === 'string' && route.effort ? { effort: route.effort } : {}),
      },
    });
  });

  ipcMain.handle('ghosts:models:list', (event) => {
    assertTrustedAppRendererEvent(event);
    return ghostPickerModels();
  });

  ipcMain.handle('ghosts:event-sources', (event) => {
    assertTrustedAppRendererEvent(event);
    return ghostEventSourceCandidates();
  });

  ipcMain.handle('ghosts:control-points:candidates', (event, point: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!isGhostControlPointId(point)) throwIpcError('INVALID_PARAMS', 'unknown control point');
    return ghostControlPointCandidates(point);
  });

  registerPluginInteraction((_event, id) => typeof id === 'string' ? id : undefined, ipcMain => {
  ipcMain.handle('ghosts:request-task-approval', async (event, id: unknown, capability: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !id.trim()) throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    if (capability !== undefined && capability !== 'observe' && capability !== 'companions' && capability !== 'checks') {
      throwIpcError('INVALID_PARAMS', 'capability must be observe, companions or checks when provided');
    }
    requireGhostAvailableForActiveSession(id);
    const isCurrent = () => {
      try { assertTrustedAppRendererEvent(event); return !event.sender.isDestroyed(); } catch { return false; }
    };
    const granted = await requestPluginTaskApproval(id, isCurrent, facts =>
      createWindowGhostInstallConsentPrompt(event.sender)({ purpose: 'task-capability', initiator: 'user', origin: 'local-file', facts }), true,
      capability ?? 'tasks');
    if (granted) broadcastGhostsChanged(getGhostManager().list());
    return { granted };
  });
  });

  ipcMain.handle('ghosts:set-enabled', async (event, id: unknown, enabled: unknown, expectedInstalledApproval: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || id.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    }
    requireGhostAvailableForActiveSession(id);
    if (typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
    }
    if (expectedInstalledApproval !== undefined && !isGhostInstallApprovalToken(expectedInstalledApproval)) {
      throwIpcError('INVALID_PARAMS', 'expectedInstalledApproval must be an install approval token');
    }
    return setGhostEnabledForUser(id, enabled, expectedInstalledApproval);
  });

  ipcMain.handle('ghosts:runtime-states', () => ({ states: runtime.listStates() }));

  ipcMain.handle('ghosts:readme', async (event, id: unknown, locale: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    const ghost = findGhostForInstanceId(id);
    if (!ghost?.manifest.readme) return null;
    const uiLocale = typeof locale === 'string' && locale.length <= 32 ? locale : getResolvedMainLocale();
    return readGhostReadmeFromDir(ghost.dir, ghost.manifest, uiLocale);
  });
  ipcMain.handle('ghosts:library-overview', pluginCommand((_e, id) => typeof id === 'string' ? id : undefined, async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    return getGhostLibraryOverview(id);
  }));
  const handoffStorageKey = (id: unknown): string => {
    const key = typeof id === 'string' && isGhostInstanceId(id) ? libraryStorageKeyFor(id) : null;
    if (!key) throwIpcError('INVALID_PARAMS', '非法插件 id');
    return key;
  };
  ipcMain.handle('ghosts:handoff-list', async (event, id: unknown, withSource?: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    if (typeof withSource === 'string') return handoffFolders.revoke(event.sender, withSource);
    if (withSource === true) {
      trackHandoffWindow(event.sender);
      return handoffFolders.list(event.sender, id, () => handoffStorageKey(id));
    }
    return getGhostHandoffStore().list(handoffStorageKey(id));
  });
  ipcMain.handle('ghosts:handoff-folder', async (event, id: unknown, source?: unknown, open?: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    if (source !== undefined) return handoffFolders.folder(event.sender, id, source, open === true);
    const key = readHandoffKey(id);
    return key ? handoffDirectory(getGhostHandoffStore().currentRoot(), key)?.dir ?? null : null;
  });
  ipcMain.handle('ghosts:handoff-delete', async (event, id: unknown, ref: unknown) => {
    assertTrustedAppRendererEvent(event);
    const key = handoffStorageKey(id);
    if (typeof ref !== 'string' || !GHOST_HANDOFF_REF_RE.test(ref)) throwIpcError('INVALID_PARAMS', '非法文件引用');
    const release = getGhostHandoffStore().hold(key);
    if (!release) throwIpcError('PRECONDITION_FAILED', '插件正在更换来源,请稍后再删除');
    try {
      return { existed: await getGhostHandoffStore().delete(key, ref) };
    } finally {
      release();
    }
  });
  registerPluginUsageIpc({
    ipcMain, assertTrusted: assertTrustedAppRendererEvent, service: currentPluginUsageService,
    lockId: id => findGhostForInstanceId(id)?.manifest.id ?? id,
    identity: id => {
      requireGhostAvailableForActiveSession(id);
      const ghost = findGhostForInstanceId(id);
      return ghost ? readPluginUsageIdentity(ghost) : null;
    },
    warn: () => log.warn('plugin usage IPC unavailable'),
  });
  ipcMain.handle('ghosts:record-view-activation', (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const activation = parsePluginViewUsageActivation(raw);
    if (!activation || !isGhostOwnerStampCurrent(activation.owner) || isAppSessionBoundaryPending()) return;
    const { eventId, instanceId, kind, source } = activation;
    recordCurrentViewActivation(activation, findGhostForUsageInstance(instanceId), () =>
      runImmediatePluginInteraction(captureInteraction(event.sender, instanceId),
        () => recordAcceptedPluginUsage(instanceId, kind, source, null, eventId)));
  });
  ipcMain.handle('ghosts:library-pick-location', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    const win = BrowserWindow.fromWebContents(event.sender);
    const picked = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false as const, cancelled: true as const };
    }
    const candidate = picked.filePaths[0];
    const validation = await validateLibraryCandidateLocation({
      candidate,
      ghostId: id,
      deps: {
        assertCurrent: requireCurrentPluginInteraction,
        getFile: () => ownerScopedUserDataPath('libraries-binding.json'),
        getManagedRoots: () => [app.getPath('userData')],
        getDefaultRoot: (gid) => ownerScopedUserDataPath('libraries', gid),
      },
      getDiskFreeBytes: (root) => statfsFreeBytes(root),
    });
    if (!validation.ok)
      return { ok: false as const, cancelled: false as const, message: toLibraryValidationMessage(validation, t) };
    return { ok: true as const, candidate, warnings: validation.warnings };
  });
  ipcMain.handle('ghosts:library-bind', async (event, id: unknown, candidate: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id) || typeof candidate !== 'string') {
      throwIpcError('INVALID_PARAMS', '参数非法');
    }
    return withGhostLibraryMutation(id, async () => {
      const slot = getGhostLibrarySlot();
      try {
        slot.setRelocating(id, true);
        await slot.disposeGhost(id);
        const set = await getGhostLibraryBindingStore().setBinding(id, candidate, (root) =>
          statfsFreeBytes(root),
        );
        if (!set.ok) return { ok: false as const, message: toLibraryValidationMessage(set, t) };
        await slot.disposeGhost(id);
        await refreshMivoLibraryExtraDirGrant();
        return { ok: true as const, warnings: set.warnings };
      } finally {
        slot.setRelocating(id, false);
      }
    });
  });
  ipcMain.handle('ghosts:library-relocate', async (event, id: unknown, candidate: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id) || typeof candidate !== 'string') {
      throwIpcError('INVALID_PARAMS', '参数非法');
    }
    const write = captureInteraction(event.sender, id);
    const manager = getGhostManager();
    const receipt = captureLibraryRelocationReceipt({
      assertTrusted: () => assertTrustedAppRendererEvent(event),
      caller: () => [event.sender.isDestroyed(), activeOwnerScopeKey(), getDataOwnerLifetime(), pluginDocument(event.sender)],
      target: () => manager.readInstalledInstanceTarget(id) ?? findInstalledGhostByInstanceId(manager.listReadOnly(), id),
    });
    return runImmediatePluginInteraction(write, () => relocateGhostLibraryTo(id, candidate, receipt));
  });
  ipcMain.handle('ghosts:library-revert-default', pluginCommand((_e, id) => typeof id === 'string' ? id : undefined, async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    return withGhostLibraryMutation(id, async () => {
      const defaultParent = path.dirname(ownerScopedUserDataPath('libraries', id));
      try {
        await fs.promises.mkdir(defaultParent, { recursive: true });
      } catch {
      }
      const res = await relocateGhostLibraryToLocked(id, defaultParent, { allowInsideManagedRoot: true });
      if (!res.ok) return res;
      await getGhostLibraryBindingStore().removeBinding(id);
      await getGhostLibrarySlot().disposeGhost(id);
      await refreshMivoLibraryExtraDirGrant();
      return { ok: true as const };
    });
  }));
  ipcMain.handle('ghosts:library-unbind', pluginCommand((_e, id) => typeof id === 'string' ? id : undefined, async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    return withGhostLibraryMutation(id, async () => {
      const slot = getGhostLibrarySlot();
      try {
        slot.setRelocating(id, true);
        await slot.disposeGhost(id);
        await getGhostLibraryBindingStore().removeBinding(id);
        await slot.disposeGhost(id);
        await refreshMivoLibraryExtraDirGrant();
        return { ok: true as const };
      } finally {
        slot.setRelocating(id, false);
      }
    });
  }));
  ipcMain.handle('ghosts:library-delete', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    const owner = captureGhostMutationOwner();
    const ghost = findGhostForInstanceId(id);
    const manager = getGhostManager();
    return confirmLibraryDelete({
      write: captureInteraction(event.sender),
      caller: () => {
        const session = getActiveAppSession();
        return JSON.stringify([session.mode, session.dataOwnerId, getDataOwnerLifetime(), pluginDocument(event.sender)]);
      },
      assertTrusted: () => {
        if (event.sender.isDestroyed()) throwIpcError('PERMISSION_DENIED', 'Plugin library window closed');
        assertTrustedAppRendererEvent(event);
      },
      target: () => ghostLibraryDeleteTargetFor(id),
      authorization: () => {
        if (!isAppSessionBoundaryPending()) return findGhostForInstanceId(id);
        const facts = manager.readInstalledInstanceTarget(id) ?? findInstalledGhostByInstanceId(manager.listReadOnly(), id);
        return facts && (owner.mode === 'cloud' || !ghostRequiresCindyAccount(facts.manifest)) ? facts : null;
      },
      selection: () => captureLibraryBeforeConfirmation(id),
      confirm: () => requestHostGhostConfirm({
        ghostId: id, ghostName: ghost?.manifest.name ?? id, ...(ghost?.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
        title: t('settings.ghosts.library.deleteConfirmTitle'), body: t('settings.ghosts.library.deleteConfirmDescription'),
        confirmText: t('settings.ghosts.library.deleteConfirmText'), cancelText: t('settings.ghosts.library.cancel'), danger: true,
      }, event.sender.id).catch(() => false),
      begin: () => beginGhostMutation(owner),
      remove: (target, selection) => deleteGhostLibraryForActiveOwner(id, target, selection),
    });
  });
  ipcMain.handle('ghosts:library-reattach-legacy', pluginCommand((_e, id) => typeof id === 'string' ? id : undefined, async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    const expectedOwner = captureGhostMutationOwner();
    const expectedTarget = ghostLibraryDeleteTargetFor(id);
    const ghost = findGhostForInstanceId(id);
    const ghostName = ghost?.manifest.name ?? id;
    const found = ghost ? await findLegacyLibraryCandidate(ghost).catch(() => null) : null;
    requireCurrentPluginInteraction();
    const targetSelection = await captureLibraryBeforeConfirmation(id);
    const sourceSelection = found?.kind === 'candidate' ? await captureLibraryBeforeConfirmation(found.fromId) : null;
    requireCurrentPluginInteraction();
    const unknownSource = found?.kind === 'candidate' && found.provenance === 'unknown'
      ? `\n\n${t('settings.ghosts.library.legacyReattachUnknownSource')}`
      : '';
    const confirmed = await requestHostGhostConfirm(
      {
        ghostId: id,
        ghostName,
        ...(ghost?.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
        title: t('settings.ghosts.library.legacyReattachConfirmTitle'),
        body: `${t('settings.ghosts.library.legacyReattachConfirmDescription')}${unknownSource}`,
        confirmText: t('settings.ghosts.library.legacyReattachConfirmText'),
        cancelText: t('settings.ghosts.library.cancel'),
        danger: false,
      },
      event.sender.id,
    ).catch(() => false);
    if (!confirmed) return { ok: false as const, cancelled: true as const };
    if (found?.kind !== 'candidate' || !sourceSelection)
      return { ok: false as const, cancelled: false as const, message: '没有可以接回的作品数据' };
    const releaseMutation = beginGhostMutation(expectedOwner);
    try {
      const res = await reattachLegacyLibraryForActiveOwner(id, expectedTarget, legacyLibraryReattachSelection(found, targetSelection, sourceSelection));
      return res.ok
        ? { ok: true as const }
        : { ok: false as const, cancelled: false as const, message: res.message };
    } catch (error) {
      log.warn('legacy library reattach failed', { id, error: error instanceof Error ? error.message : String(error) });
      return { ok: false as const, cancelled: false as const, message: error instanceof LibrarySwapNeedsRestartError
        ? t('settings.ghosts.library.legacyReattachNeedsRestart') : '请刷新作品库状态后重试' };
    } finally {
      releaseMutation();
    }
  }));

  ipcMain.handle('ghosts:reload', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || id.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    }
    requireGhostAvailableForActiveSession(id);
    const ghost = findGhostForInstanceId(id);
    if (!ghost) throwIpcError('NOT_FOUND', `未装入意识 ${id}`);
    if (!ghost.enabled) throwIpcError('INVALID_PARAMS', `意识 ${id} 处于沉睡态`);
    runtime.resetFuse(installedGhostStoragePart(ghost));
    const result = await runtime.spawn(ghost);
    if (!result.ok) throwIpcError('INTERNAL', result.reason);
    return { state: result.state };
  });

  if (!app.isPackaged) {
    ipcMain.handle(
      'ghosts:dev-runtime',
      async (event, action: unknown, id: unknown, payload: unknown) => {
        assertTrustedAppRendererEvent(event);
        if (action === 'status') return { states: runtime.listStates() };
        if (typeof id !== 'string' || id.trim().length === 0) {
          throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
        }
        switch (action) {
          case 'spawn': {
            requireGhostAvailableForActiveSession(id);
            const ghost = findGhostForInstanceId(id);
            if (!ghost) throwIpcError('NOT_FOUND', `未装入意识 ${id}`);
            if (!ghost.enabled) throwIpcError('INVALID_PARAMS', `意识 ${id} 处于沉睡态,先唤醒`);
            const result = await runtime.spawn(ghost);
            if (!result.ok) throwIpcError('INTERNAL', result.reason);
            return { state: result.state };
          }
          case 'stop': {
            const target = findGhostForInstanceId(id);
            const runtimeId = target ? installedGhostStoragePart(target) : id;
            runtime.stop(runtimeId);
            await pluginRetirement.retire(runtimeId);
            return { state: runtime.stateOf(runtimeId) };
          }
          case 'crash': {
            const target = findGhostForInstanceId(id);
            const runtimeId = target ? installedGhostStoragePart(target) : id;
            if (!runtime.crashForTest(runtimeId)) throwIpcError('INVALID_PARAMS', `意识 ${id} 不在运行中`);
            return { state: runtime.stateOf(runtimeId) };
          }
          case 'call': {
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
              throwIpcError('INVALID_PARAMS', 'call payload must be an object');
            }
            const request = payload as { tool?: unknown; args?: unknown };
            if (typeof request.tool !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(request.tool)) {
              throwIpcError('INVALID_PARAMS', 'tool must be a valid plugin tool name');
            }
            const args = request.args ?? {};
            if (!args || typeof args !== 'object' || Array.isArray(args)) {
              throwIpcError('INVALID_PARAMS', 'args must be an object');
            }
            let encodedArgs: string;
            try {
              encodedArgs = JSON.stringify(args);
            } catch {
              throwIpcError('INVALID_PARAMS', 'args must be JSON serializable');
            }
            if (encodedArgs.length > 256 * 1024) {
              throwIpcError('INVALID_PARAMS', 'args are too large');
            }
            requireGhostAvailableForActiveSession(id);
            return getGhostPipeDispatcher().callGhostTool({
              ghostId: id,
              recordUsage: false,
              tool: request.tool,
              args: args as Record<string, unknown>,
            });
          }
          default:
            throwIpcError('INVALID_PARAMS', `未知 action ${JSON.stringify(action)}`);
        }
      },
    );
  }
}

export const GHOST_PREVIEW_MEDIA_CHANNEL = 'ghosts:preview-media';

let previewGateSingleton: GhostPreviewGate | null = null;

function getGhostPreviewGate(): GhostPreviewGate {
  if (!previewGateSingleton) {
    previewGateSingleton = new GhostPreviewGate({
      ghostCanRead: (hash, ghostId) => ledger.ghostCanRead(hash, ghostId),
      getBlobInfo: (hash) => ledger.getBlobInfo(hash),
      blobUrl: (hash, ext) => blobStore.blobUrl(hash, ext),
    });
  }
  return previewGateSingleton;
}

export function handleGhostPreviewNavigation(
  ghostId: string,
  url: string,
  hostContents: WebContents,
  guestContents: WebContents,
  isOwnerActive: () => boolean,
  instanceId?: string,
): void {
  void runGhostPreviewNavigation(
    { ghostId, url, hostContents, guestContents },
    {
      request: (request) => getGhostPreviewGate().request({
        ...request,
        ...(instanceId !== undefined ? { instanceId } : {}),
      }),
      isOwnerActive,
      send: (outcome) => {
        sendGhostContentsPush(hostContents, GHOST_PREVIEW_MEDIA_CHANNEL, {
          ghostId,
          src: outcome.src,
          kind: outcome.kind,
        });
      },
      logger: log,
    },
  );
}

let externalLinkGateSingleton: GhostExternalLinkGate | null = null;

function getGhostExternalLinkGate(): GhostExternalLinkGate {
  if (!externalLinkGateSingleton) {
    externalLinkGateSingleton = new GhostExternalLinkGate({
      declaredExternalUrls: (ghostId) => {
        const ghost = findGhostForInstanceId(ghostId);
        return ghost && ghost.enabled ? ghostExternalLinkUrls(ghost.manifest) : null;
      },
    });
  }
  return externalLinkGateSingleton;
}

export function handleGhostExternalLinkNavigation(
  ghostId: string,
  url: string,
  hostContents: WebContents,
  guestContents: WebContents,
  isOwnerActive: () => boolean,
  instanceId?: string,
): void {
  void runGhostExternalLinkNavigation(
    { ghostId: instanceId ?? ghostId, url, hostContents, guestContents },
    {
      gate: getGhostExternalLinkGate(),
      resolveOwner: (contents) => BrowserWindow.fromWebContents(contents),
      confirmInWindow: (owner, options) => confirmInWindow(owner, options),
      openExternal: (targetUrl) => shell.openExternal(targetUrl),
      translate: t,
      logger: log,
      isOwnerActive,
    },
  );
}

export function resolveGhostWebviewAttach(
  partitionClaim: unknown,
  src: unknown,
): {
  ghost: InstalledGhost;
  partition: string;
  owner: { mode: AppSessionMode; dataOwnerId: string };
} | null {
  if (typeof src !== 'string') return null;
  const owner = getActiveAppSession();
  const resolvedPartition = resolveGhostWebviewPartitionClaim(partitionClaim, owner);
  if (!resolvedPartition) return null;
  if (!isPluginInstanceKey(resolvedPartition.ghostId)) return null;
  const ghost = findGhostForInstanceId(resolvedPartition.ghostId);
  if (!ghost || !ghost.enabled) return null;
  if (libraryRestartRequiredReason(resolvedPartition.ghostId) !== null) return null;
  if (resolvedPartition.ghostId !== installedGhostStoragePart(ghost)) return null;
  const partition = ownerScopedGhostPartitionForInstalledGhost(ghost, owner);
  if (!partition) return null;
  const allowedPaths = ghostWebviewEntryPaths(ghost.manifest);
  if (allowedPaths.length === 0) return null;
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return null;
  }
  if (url.protocol !== `${GHOST_SCHEME}:` || url.host !== ghost.manifest.id) return null;
  if (!allowedPaths.includes(url.pathname)) return null;
  ensureGhostProtocolRegistered(ghost, owner);
  return {
    ghost,
    partition,
    owner: { mode: owner.mode, dataOwnerId: owner.dataOwnerId! },
  };
}

function setGhostWorkdirDisabledAndNotify(workdir: string, storedId: string, disabled: boolean): string[] {
  const wasDisabled = isGhostDisabledForWorkdir(storedId, workdir);
  const next = setGhostDisabledForWorkdir(workdir, storedId, disabled);
  if (wasDisabled !== disabled) {
    getGhostSetupChangeBus().emit(storedId, { source: 'workdir_policy' });
    broadcastGhostWindowPush('ghosts:workdir-prefs-changed', {
      workdirKey: normalizeWorkdirKey(workdir), disabled: next,
    });
    notifyMobilePluginsChanged();
  }
  return next;
}

function broadcastGhostProvisioning(active: boolean): void {
  broadcastGhostWindowPush('ghosts:provisioning', { active });
}

export function republishGhostRoster(opts?: { projectionOnly?: boolean }): void {
  if (opts?.projectionOnly && !managerSingleton) return;
  broadcastGhostsChanged(getGhostManager().list(), false, opts);
}

function broadcastGhostsChanged(
  ghosts: InstalledGhost[],
  rosterAuthoritative = false,
  opts?: {
    projectionOnly?: boolean;
  },
): void {
  if (!opts?.projectionOnly) {
    invalidatePluginUsageEnabledSample();
    setRuntimePluginDefaultsFrom(ghosts);
    if (hasPluginHostTools()) reconcilePluginHostTools(new Map(ghosts.filter(ghost => hasPluginHostToolGroupApproval(ghost, 'computer'))
      .map(ghost => [installedGhostStoragePart(ghost), ghostInstallApprovalToken(ghost.approval)])));
    taskEventIndex.replace(ghosts, getGhostOwnerPushStamp());
    setTaskChangeListener((event, owner) => {
      if (isGhostOwnerStampCurrent(owner)) taskEventIndex.publish(event, owner, getGhostSubscriptionGateway);
    }, taskEventIndex.subscribedKinds());
    managerSingleton?.invalidateNotificationCandidates();
    refreshPluginApps(ghosts, { find: findGhostForInstanceId,
      evidence: id => getGhostManager().approvedInstallEvidence(id), available: () => !isGhostBoundaryPending(),
      ...(typeof getGhostManager().readInstalledInstanceAppAuth === 'function' ? {
        verify: id => {
          const auth = getGhostManager().readInstalledInstanceAppAuth(id);
          if (auth === undefined) return undefined;
          return auth && (getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(auth.manifest)) ? auth : null;
        },
      } : {}) });
    getGhostSetupManifestTracker().note(ghosts);
    sweepRevokedGhostUnread(ghosts, rosterAuthoritative);
    getGhostBrowserExtensionSlot().reconcile(ghosts);
    reconcilePluginHarnesses(ghosts);
  }
  const available = ghosts.filter((ghost) =>
    isGhostAvailableForActiveSession(installedGhostStoragePart(ghost)),
  );
  let ledgerLookup: GhostLedgerLookup | undefined;
  if (typeof getPluginMarketLedger === 'function') {
    try {
      ledgerLookup = getPluginMarketLedger().createReadOnlyLookup();
    } catch {
      ledgerLookup = undefined;
    }
  }
  let byokDirectory: ReturnType<typeof readByokPluginDirectory> | undefined;
  if (typeof readByokPluginDirectory === 'function') {
    try {
      byokDirectory = readByokPluginDirectory();
    } catch {
      byokDirectory = undefined;
    }
  }
  const timestampsById =
    typeof readGhostActivityTimestampsById === 'function'
      ? readGhostActivityTimestampsById(available, undefined, ledgerLookup)
      : undefined;
  const batch = ledgerLookup || byokDirectory ? { ledgerLookup, byokDirectory } : undefined;
  const visible = available.map((ghost) =>
    projectGhostForRenderer(ghost, timestampsById?.get(installedGhostStoragePart(ghost)), batch),
  );
  broadcastGhostWindowPush('ghosts:changed', { ghosts: visible, rosterChanged: !opts?.projectionOnly });
  notifyMobilePluginsChanged();
  if (ghostsChangedObserver) {
    try {
      ghostsChangedObserver(visible);
    } catch (err) {
      log.warn('ghosts-changed observer failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (!opts?.projectionOnly) scheduleGhostSkillReconcile();
}

let skillReconcileInFlight = false;
let skillReconcilePending = false;
let skillReconcileRetryTimer: ReturnType<typeof setTimeout> | null = null;
const SKILL_RECONCILE_RETRY_MS = 1_000;

function scheduleGhostSkillReconcileRetry(): void {
  skillReconcilePending = true;
  if (skillReconcileRetryTimer) return;
  skillReconcileRetryTimer = setTimeout(() => {
    skillReconcileRetryTimer = null;
    scheduleGhostSkillReconcile();
  }, SKILL_RECONCILE_RETRY_MS);
  skillReconcileRetryTimer.unref?.();
}

function scheduleGhostSkillReconcile(): void {
  skillReconcilePending = true;
  if (skillReconcileInFlight) return;
  skillReconcileInFlight = true;
  void (async () => {
    try {
      while (skillReconcilePending) {
        skillReconcilePending = false;
        let releaseLease: (() => void) | null = null;
        try {
          const owner = captureGhostMutationOwner();
          if (!owner.dataOwnerId) {
            skillReconcileInFlight = false;
            return;
          }
          const result = await withGhostSkillProjectionReconcile(owner.dataOwnerId, async () => {
            releaseLease = beginGhostMutation(owner);
            return reconcileGhostSkillLinks({
              ghosts: getGhostManager().list(),
              brainRoot: brainRootDir(),
              approvalStateRoot: getGhostManager().approvalStateRoot(),
              assertOwnerStable: () => assertGhostSkillProjectionStableOwner(owner.dataOwnerId!),
              validateApprovedSkillSnapshot: (ghost) =>
                getGhostManager().verifyApprovedSkillSnapshot(ghost),
            });
          });
          if (result.warnings.length > 0) {
            log.warn('ghost skill reconcile warnings', { warnings: result.warnings });
          }
          if (result.changed) {
            log.info('ghost skill links reconciled', {
              actions: result.actions.filter((a) => a.op !== 'kept'),
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (
            isAppSessionBoundaryPending() ||
            message.includes('projection is not stable') ||
            message.includes('boundary lock is busy or unavailable')
          ) {
            scheduleGhostSkillReconcileRetry();
            break;
          }
          log.warn('ghost skill reconcile failed', {
            error: message,
          });
        } finally {
          const release = releaseLease as (() => void) | null;
          release?.();
        }
      }
    } finally {
      skillReconcileInFlight = false;
    }
  })();
}

let ghostsChangedObserver: ((ghosts: InstalledGhost[]) => void) | null = null;

export function setGhostsChangedObserver(
  observer: ((ghosts: InstalledGhost[]) => void) | null,
): void {
  ghostsChangedObserver = observer;
}

export function refreshGhostLocalization(previousLocale: SupportedLocale): void {
  if (!managerSingleton) return;
  const manager = managerSingleton;
  const { region, organization } = currentGhostAppContext().context;
  refreshGhostLocalizationIfChanged({
    region,
    ...(organization ? { organization } : {}),
    previousLocale,
    currentLocale: getResolvedMainLocale(),
    list: () => manager.list(),
    broadcastChanged: (ghosts) => {
      refreshPluginApps(ghosts, { find: findGhostForInstanceId,
        evidence: id => manager.approvedInstallEvidence(id), available: () => !isGhostBoundaryPending(),
        ...(typeof manager.readInstalledInstanceAppAuth === 'function' ? {
          verify: id => {
            const auth = manager.readInstalledInstanceAppAuth(id);
            if (auth === undefined) return undefined;
            return auth && (getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(auth.manifest)) ? auth : null;
          },
        } : {}) });
      reconcilePluginHarnesses(ghosts);
      broadcastGhostsChanged(ghosts, false, { projectionOnly: true });
    },
    sendContextChanged: (ghost, message) => sendToGhostLogic(installedGhostStoragePart(ghost), message),
  });
}

function broadcastGhostRecentUsageChanged(ids: string[]): void {
  broadcastGhostWindowPush('ghosts:recent-usage-changed', { ids });
}

function broadcastGhostRuntimeStates(): void {
  const states = runtimeSingleton?.listStates() ?? {};
  broadcastGhostWindowPush('ghosts:runtime-changed', { states });
}

export function getGhostRuntimeStates(): ReturnType<GhostRuntime['listStates']> {
  return runtimeSingleton?.listStates() ?? {};
}

export function refreshInstalledPluginApps(): void {
  const manager = getGhostManager();
  refreshPluginApps(manager.list(), { find: findGhostForInstanceId,
    evidence: id => manager.approvedInstallEvidence(id), available: () => !isGhostBoundaryPending(),
    ...(typeof manager.readInstalledInstanceAppAuth === 'function' ? {
      verify: id => {
        const auth = manager.readInstalledInstanceAppAuth(id);
        if (auth === undefined) return undefined;
        return auth && (getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(auth.manifest)) ? auth : null;
      },
    } : {}) });
}
