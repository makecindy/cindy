import type { DesktopCcPrefs } from '../../shared/imTaskDefaultsCore.js';
import { ghostInstallApprovalToken } from '../../shared/ghost.js';
import * as bots from './host';
import { createBotImTransport, removeWechatCompanionBinding, DINGTALK_CONFIG, WECOM_CONFIG } from './shared/botImTransportFactoryCore.js';
import { configureCloudWechatManagement } from '../host-settings/managementBots.js';

import path from 'node:path';

import { ipcMain, BrowserWindow, dialog, shell, type IpcMainEvent } from 'electron';
import { and, eq, ne } from 'drizzle-orm';

import { isHostClientMode } from '../host-client-mode.js';
import { readClientImBindings, routePersonalImCall } from './clientImControl.js';
import { getDbClient } from '../localDb/client/current';
import {
  captureSessionRuntimeControlOwnerEpoch,
  sessionRuntimeControlOwnerEpochMatches,
} from '../maker-ipc/sessionRuntimeControl.js';
import { sessions } from '../localDb/schema';
import { getGhostManager, isGhostAvailableForActiveSession } from '../cindy-brain/index.js';
import { hasPluginTargetApproval } from '../cindy-brain/taskCapability.js';
import { sendToCurrentGhostLogic } from '../cindy-brain/runtime/electronSandboxAdapter.js';
import { clearPluginImPairingCandidates } from './shared/pluginImPairingCandidates.js';
import { regionalClientGate, quiesceRegionalSessions, type RegionalClientPorts } from './regionalClientHandoff.js';
import {
  im,
  clientModeIm,
  nonRegionalIm,
  feishuIm,
  discordIm,
  telegramIm,
  dingtalkIm,
  wechatCompatibilityPolicy,
  wechatIm,
  wecomIm,
} from './host';
import { wireFeishuOrchestrator } from './feishu';
import { FEISHU_ORCHESTRATOR_CONFIG } from './shared/feishuOrchestratorConfig';
import { desktopFeishuAdapterPorts } from './feishu/adapter';
import { backfillPersonalFeishuSessions } from './feishu/legacySessionBackfill';
import { wireDiscordOrchestrator } from './discord/index.desktop';
import { DISCORD_ORCHESTRATOR_CONFIG } from './discord';
import { wireTelegramOrchestrator } from './telegram/index.desktop.js';
import { TELEGRAM_ORCHESTRATOR_CONFIG as TELEGRAM_CONFIG } from './telegram/index.js';
import { bindDesktopImRuntime } from './shared/runtimePorts.desktop.js';
import { listTelegramKnownGroups } from './telegram/groupWindow';
import { wireDingTalkOrchestrator } from './dingtalk';
import { wireWechatOrchestrator } from './wechat';
import { wireWecomOrchestrator } from './wecom';
import { registerPersonalImChatSources } from './chatSourcesWiring';
import { resetTelegramGroupContextCursors } from './telegram/groupWindow';
import { resetChannelGroupContextCursors } from './shared/channelGroupWindow';
import { getImOrchestrator, listImOrchestrators } from './shared/orchestrator';
import {
  broadcastBotImConnectionsChanged,
  configureBotImConnectionRuntime,
  readBotProfileStatus,
  registerBotImConnectionIpc as registerBotImConnectionRuntimeIpc,
  regionalTeammates, beginBotImRetirement,
  startBotImConnections,
  stopBotImConnections,
} from './shared/botImConnectionRuntime';
import {
  bindPluginImConnection,
  configurePluginImLanes,
  isActivePluginImConnection,
  listPluginImSettingsLanes,
  managePluginImSettingsLane,
  pluginImConnectionViews,
  pluginImPairingCandidateViews,
  unbindPluginImConnection,
  unbindPluginImConnectionsForBot,
} from './shared/pluginImLaneRuntime.js';
import {
  configureBotImPersonalAdoption,
  registerBotImPersonalAdoptionIpc,
} from './shared/botImPersonalAdoption';
import { registerBotImFeishuRegistrationIpc } from './shared/botImFeishuRegistrationIpc';
import {
  cancelLocalWecomTeammateRegistration,
  registerBotImWecomRegistrationIpc,
} from './shared/botImWecomRegistrationIpc';
import { readTelegramBehavior } from './telegram/behaviorStore';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { assertOwnerScopeSettledForWrite, ownerScopedImSecrets } from './ownerScopedStorage';
import { backfillLegacyImDefaultRoutesAtStartup } from './shared/channelDefaultRouteSync';
import { prepareImDefaultSettingsChangeWith, type PreparedImDefaultSettingsChange } from './defaultSettingsPrepareCore';
import type { ImDefaultSettingsChannel } from '../../shared/imDefaultSettings';
import { createSerializedConnectionLifecycle } from './connectionLifecycle';
import {
  activateImAccountBoundary,
  captureImAccountGeneration,
  deactivateImAccountBoundary,
  isImAccountGenerationCurrent,
  waitForImAccountGenerationIdle,
} from './accountBoundary';
import { configureImAccountScope } from './accountScopeBridge';
import type { ImOrchestratorConfig } from './shared/types';
import { bindingStore, executeDetach } from './binding';
import { IM_DEFAULT_EFFORT_OVERRIDES, IM_DEFAULT_SETTINGS, IM_DEFAULT_SETTINGS_CHANNELS } from '../../shared/imDefaultSettings';
import { getAuthState } from '../authManager';
import { getUpdateStatus, isUpdateRelaunchImminent } from '../updateService';

import { createLogger } from '../logger';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { readPersonalChannelChoice } from './shared/personalChannelStore';
import {
  broadcastPersonalChannelState,
  clearPersonalChannelState,
  registerPersonalChannelIpc,
} from './shared/personalChannelIpc';
import { throwIpcError } from '../utils/ipcValidate';
import { registerCloudDomainCall } from '../host-settings/managementCalls';
import { openManagementAuthorization } from '../host-settings/managementAuthorization.js';
import { withBotProfileLocks } from '../maker-ipc/botProfileLock.js';
import { createDomesticWechatOperations } from './wechat/WechatIM.js';
import { captureDomesticImOwnership } from './domesticImOwnershipCore.js';
import { runDomesticImOperation, type DomesticImChannel, type DomesticImPorts } from './domesticImOperationsCore.js';
import { CLOUD_WECHAT_WORKING_DIR_SET } from '../../shared/cloudImSettings';
import { legacyWechatChannelSettings } from '../savedSettingsProjections';
import {
  readWechatChannelSettings,
  writeWechatWorkingDir,
} from './wechat/channelSettings';

export function registerBotImConnectionIpc(): void {
  registerBotImConnectionRuntimeIpc();
  registerBotImPersonalAdoptionIpc();
  registerPersonalChannelIpc();
  registerBotImFeishuRegistrationIpc();
  registerBotImWecomRegistrationIpc();
}
export {
  registerTelegramBotConfigIpc,
  im,
  feishuIm,
  discordIm,
  telegramIm,
  dingtalkIm,
  wechatIm,
  wecomIm,
} from './host';

const log = createLogger('main:im');
bindDesktopImRuntime();

let wired = false;

export interface WechatSettingsApi {
  getState(): unknown;
  getChannelSettings(): unknown;
  setCompanion(botId: string | null): Promise<unknown>;
  setSyncDesktopReplies(enabled: boolean): Promise<unknown>;
  setLongTaskProcessingNotice(enabled: boolean): Promise<unknown>;
  unbind(): Promise<unknown>;
  cancelAuthorization(): Promise<unknown>;
}
let wechatSettingsApi: WechatSettingsApi | null = null;
export function getWechatSettingsApi(): WechatSettingsApi | null {
  return wechatSettingsApi;
}

export type { DesktopCcPrefs } from '../../shared/imTaskDefaultsCore.js';

let _desktopCcPrefs: DesktopCcPrefs | null = null;

export function getDesktopCcPrefs(): DesktopCcPrefs | null {
  return _desktopCcPrefs;
}

function broadcastToAllWindows(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(channel, payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`broadcast to window failed: ${msg}`);
    }
  }
}

const WECHAT_CONFIG: ImOrchestratorConfig = {
  agentKind: IM_DEFAULT_SETTINGS.agentKind,
  defaultModel: IM_DEFAULT_SETTINGS.agents[IM_DEFAULT_SETTINGS.agentKind].model,
  defaultPermissionMode: IM_DEFAULT_SETTINGS.permissionMode,
  effortOverrides: IM_DEFAULT_EFFORT_OVERRIDES,
};

export function startImOrchestrators(): void {
  wechatCompatibilityPolicy.start();
  if (wired) return;
  wired = true;
  deactivateImAccountBoundary();

  ipcMain.on('desktop:cc-prefs-changed', (_e: IpcMainEvent, prefs: unknown) => {
    if (prefs && typeof prefs === 'object') {
      const p = prefs as Partial<DesktopCcPrefs>;
      _desktopCcPrefs = {
        ...(prefs as DesktopCcPrefs),
        providerId:
          typeof p.providerId === 'string' ? p.providerId : p.providerId === null ? null : undefined,
      };
    }
  });

  const personalCompanion = (channel: 'feishu' | 'discord' | 'telegram' | 'dingtalk' | 'wecom') =>
    () => readPersonalChannelChoice(channel).companionBotId;
  wireFeishuOrchestrator(feishuIm, FEISHU_ORCHESTRATOR_CONFIG, {
    adapterPorts: desktopFeishuAdapterPorts,
    companionBotId: personalCompanion('feishu'),
  });
  wireDiscordOrchestrator(discordIm, DISCORD_ORCHESTRATOR_CONFIG, { companionBotId: personalCompanion('discord') });
  wireTelegramOrchestrator(telegramIm, TELEGRAM_CONFIG, { companionBotId: personalCompanion('telegram') });
  wireDingTalkOrchestrator(dingtalkIm, DINGTALK_CONFIG, { companionBotId: personalCompanion('dingtalk') });
  wireWechatOrchestrator(wechatIm, WECHAT_CONFIG);
  wireWecomOrchestrator(wecomIm, WECOM_CONFIG, { companionBotId: personalCompanion('wecom') });
  registerPersonalImChatSources();

  configureCloudWechatManagement({
    state: () => regionalClientGate.run('wechat', () => wechatIm.getState()),
    authorize: signal => regionalClientGate.run('wechat', () => connectionLifecycle.runWhileStarted(() => wechatIm.authorize(signal))),
    unbind: () => regionalClientGate.run('wechat', () => connectionLifecycle.runWhileStarted(() => wechatIm.unbind())),
  });
  configurePluginImLanes({
    readPlugin: (id) => {
      const installed = getGhostManager().findInstalledInstance(id);
      if (!installed) return undefined;
      return {
        name: installed.manifest.imEntranceMetadata?.name ?? installed.manifest.name,
        approval: ghostInstallApprovalToken(installed.approval),
        enabled: installed.manifest.imEntrance === true && hasPluginTargetApproval(installed)
          && isGhostAvailableForActiveSession(id),
      };
    },
    changed: broadcastBotImConnectionsChanged,
    send: (id, message) => {
      const installed = getGhostManager().findInstalledInstance(id);
      if (installed && hasPluginTargetApproval(installed)) sendToCurrentGhostLogic(installed, message);
    },
  });
  configureBotImConnectionRuntime({
    pluginConnections: {
      list: pluginImConnectionViews,
      pairingCandidates: pluginImPairingCandidateViews,
      bind: bindPluginImConnection,
      has: isActivePluginImConnection,
      unbind: unbindPluginImConnection,
      unbindForBot: unbindPluginImConnectionsForBot,
      lanes: listPluginImSettingsLanes,
      manageLane: managePluginImSettingsLane,
    },
    removeWechatCompanionBinding: (update, isCurrent) => {
      const generation = captureImAccountGeneration();
      if (generation === null) return Promise.reject(new Error('ACCOUNT_CHANGED'));
      return regionalClientGate.run('wechat', check => removeWechatCompanionBinding(wechatIm, update, isCurrent, () => {
        check();
        if (!isImAccountGenerationCurrent(generation)) throw new Error('ACCOUNT_CHANGED');
      }));
    },
    create: record => createBotImTransport(record, bots, {
      feishu: desktopFeishuAdapterPorts,
      telegram: (im, config, options) => wireTelegramOrchestrator(im, config, { ...options, sessionAuthIpc: false }),
      discord: (im, config, options) => wireDiscordOrchestrator(im, config, { ...options, sessionAuthIpc: false }),
    }),
    settingsIdentity: () => ({
      telegramToken: ownerScopedImSecrets.read('telegram-bot-token')?.trim() || null,
      feishuAppId: ownerScopedImSecrets.read('feishu_bot_app_id')?.trim() || null,
      wecomBotId: ownerScopedImSecrets.read('wecom-bot-id')?.trim() || null,
      dingtalkAppKey: ownerScopedImSecrets.read('dingtalk-bot-app-key')?.trim() || null,
      discordToken: ownerScopedImSecrets.read('discord-bot-token')?.trim() || null,
    }),
    listKnownGroups: (record) =>
      record.channel === 'telegram' && record.botContextId
        ? listTelegramKnownGroups(record.botContextId)
        : Promise.resolve([]),
    personalFeishuIm: () => feishuIm,
  });

  configureBotImPersonalAdoption({
    isReady: () => connectionLifecycle.isStarted(),
    telegramGroupActivation: () => readTelegramBehavior().groupActivation,
    onPersonalChannelCleared: (channel) => broadcastPersonalChannelState(channel),
    personal: {
      telegram: {
        identity: () => {
          const username = telegramIm.getConfigState().botUsername;
          return username ? `@${username}` : null;
        },
        isBusy: () => getImOrchestrator('telegram')?.turnRunner.hasActiveWork() === true,
        stop: () => telegramIm.dispose(),
        start: () => telegramIm.init(),
        clear: () => telegramIm.init(),
      },
      feishu: {
        identity: () => feishuIm.getBotAppId() ?? (ownerScopedImSecrets.read('feishu_bot_app_id')?.trim() || null),
        isBusy: () => getImOrchestrator('feishu')?.turnRunner.hasActiveWork() === true,
        stop: () => feishuIm.dispose(),
        start: () => feishuIm.init(),
        clear: () => feishuIm.clearCredentials(),
      },
      wecom: {
        identity: () => wecomIm.getConfigState().botId,
        isBusy: () => getImOrchestrator('wecom')?.turnRunner.hasActiveWork() === true,
        stop: () => regionalClientGate.stopPersonal('wecom', () => wecomIm.dispose()),
        start: () => regionalClientGate.startPersonal('wecom', () => wecomIm.init()),
        clear: () => regionalClientGate.run('wecom', async () => {
          await wecomIm.clearCredentials();
        }),
      },
      dingtalk: {
        identity: () => dingtalkIm.getPublicState().appKey,
        isBusy: () => getImOrchestrator('dingtalk')?.turnRunner.hasActiveWork() === true,
        stop: () => regionalClientGate.stopPersonal('dingtalk', () => dingtalkIm.dispose()),
        start: () => regionalClientGate.startPersonal('dingtalk', () => dingtalkIm.init()),
        clear: () => regionalClientGate.run('dingtalk', () => dingtalkIm.clearCredentials()),
      },
      discord: {
        identity: () => {
          const status = discordIm.getStatus();
          return status.kind === 'connected' && status.appId ? status.appId : null;
        },
        isBusy: () => getImOrchestrator('discord')?.turnRunner.hasActiveWork() === true,
        stop: () => discordIm.dispose(),
        start: () => discordIm.init(),
        clear: () => discordIm.init(),
      },
    },
  });

  const wechat = createDomesticWechatOperations(wechatIm, {
    ownerRoot: owner => { assertOwnerScopeSettledForWrite(owner); return ownerScopedUserDataPath(); },
    withLocks: withBotProfileLocks,
    botActive: async id => await readBotProfileStatus(id) === 'active',
    changed: (_owner, state) => broadcastToAllWindows('wechatBot:channel-settings-changed', state),
  });
  const unsupported = (): never => { throwIpcError('UNSUPPORTED_CAPABILITY', 'Not a WeChat operation'); };
  const ports: DomesticImPorts = {
    wechat, wecom: unsupported, dingtalk: unsupported,
    get notifications(): never { return unsupported(); },
    clearPersonalChannel: (platform, owner, check) => {
      check();
      return clearPersonalChannelState(platform, owner);
    },
  };
  type WechatChannel = Extract<DomesticImChannel, `wechatBot:${string}`>;
  const runWechat = (channel: WechatChannel, ...args: unknown[]) =>
    regionalClientGate.run(channel, () => runWechatLocal(channel, ...args));
  const runWechatLocal = (channel: WechatChannel, ...args: unknown[]) => {
    const openUrl = (url: string) => openManagementAuthorization(url, target => shell.openExternal(target));
    const snapshot = channel === 'wechatBot:get-state';
    const requestedGeneration = captureImAccountGeneration();
    if (
      channel === 'wechatBot:authorize' || channel === 'wechatBot:unbind' || channel === 'wechatBot:set-companion'
      || (!snapshot && requestedGeneration === null)
    ) {
      const requestedOwner = activeOwnerScopeKey();
      const requestedSignal = desktopWechatLifetime.signal;
      return connectionLifecycle.runWhileStarted(() => {
        if (!requestedOwner) throw new Error('[PRECONDITION_FAILED] Domestic IM identity unavailable');
        if (
          requestedSignal.aborted
          || activeOwnerScopeKey() !== requestedOwner
          || (requestedGeneration !== null && !isImAccountGenerationCurrent(requestedGeneration))
        ) {
          throw new Error('[PRECONDITION_FAILED] Domestic IM ownership changed');
        }
        const scope = captureDesktopWechatScope(false, requestedSignal);
        if (scope.owner !== requestedOwner) {
          throw new Error('[PRECONDITION_FAILED] Domestic IM ownership changed');
        }
        return runDomesticImOperation(ports, scope, channel, args, openUrl);
      });
    }
    return runDomesticImOperation(
      ports,
      captureDesktopWechatScope(snapshot),
      channel,
      args,
      openUrl,
    );
  };
  const setWechatCompanion = async (botId: unknown, options?: unknown) => {
    try { return await runWechat('wechatBot:set-companion', botId, options); }
    catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code.startsWith('[INVALID_ARGUMENT]')) throwIpcError('INVALID_ARGUMENT', 'Invalid buddy');
      if (code.startsWith('[')) throw error;
      throwIpcError('PRECONDITION_FAILED',
        ['WECHAT_CONNECTION_BUSY', 'BOT_INACTIVE', 'WECHAT_COMPANION_IN_USE'].includes(code)
          ? code : 'WECHAT_COMPANION_UPDATE_FAILED');
    }
  };
  wechatSettingsApi = {
    getState: () => regionalClientGate.run('wechat', () => wechatIm.getState()),
    getChannelSettings: () => regionalClientGate.run('wechat', () => readWechatChannelSettings()),
    setCompanion: setWechatCompanion,
    setSyncDesktopReplies: enabled => runWechat('wechatBot:set-sync-desktop-replies', enabled),
    setLongTaskProcessingNotice: enabled => runWechat('wechatBot:set-long-task-processing-notice', enabled),
    unbind: () => runWechat('wechatBot:unbind'),
    cancelAuthorization: () => regionalClientGate.run('wechat', () => runWechatLocal('wechatBot:cancel-authorization')),
  };

  ipcMain.handle('wechatBot:get-state', (event) => {
    assertTrustedAppRendererEvent(event);
    return runWechat('wechatBot:get-state');
  });
  ipcMain.handle('wechatBot:authorize', (event) => {
    assertTrustedAppRendererEvent(event);
    return regionalClientGate.authorization('authorize', event.sender, () => runWechatLocal('wechatBot:authorize'));
  });
  ipcMain.handle('wechatBot:cancel-authorization', (event) => {
    assertTrustedAppRendererEvent(event);
    return regionalClientGate.authorization('cancel', event.sender, () => runWechatLocal('wechatBot:cancel-authorization'));
  });
  ipcMain.handle('wechatBot:unbind', (event) => {
    assertTrustedAppRendererEvent(event);
    return runWechat('wechatBot:unbind');
  });
  ipcMain.handle('wechatBot:get-channel-settings', (event) => {
    assertTrustedAppRendererEvent(event);
    return regionalClientGate.run('wechat', () => legacyWechatChannelSettings(readWechatChannelSettings()));
  });
  ipcMain.handle('wechatBot:get-channel-settings:v2', (event) => {
    assertTrustedAppRendererEvent(event);
    return regionalClientGate.run('wechat', () => readWechatChannelSettings());
  });
  ipcMain.handle('wechatBot:set-companion', async (event, botId: unknown, options?: unknown) => {
    assertTrustedAppRendererEvent(event);
    return legacyWechatChannelSettings(await setWechatCompanion(botId, options) as ReturnType<typeof readWechatChannelSettings>);
  });
  ipcMain.handle('wechatBot:set-sync-desktop-replies', (event, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof enabled !== 'boolean') throwIpcError('INVALID_ARGUMENT', 'WECHAT_SYNC_DESKTOP_REPLIES_INVALID');
    return runWechat('wechatBot:set-sync-desktop-replies', enabled);
  });
  ipcMain.handle('wechatBot:set-long-task-processing-notice', (event, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof enabled !== 'boolean') throwIpcError('INVALID_ARGUMENT', 'WECHAT_LONG_TASK_PROCESSING_NOTICE_INVALID');
    return runWechat('wechatBot:set-long-task-processing-notice', enabled);
  });
  ipcMain.handle('wechatBot:choose-working-directory', async (event) => {
    assertTrustedAppRendererEvent(event);
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || owner.isDestroyed()) throw new Error('WECHAT_SETTINGS_WINDOW_UNAVAILABLE');
    const pick = async () => {
      const result = await dialog.showOpenDialog(owner, {
        properties: ['openDirectory', 'createDirectory'],
      });
      return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
    };
    return regionalClientGate.chooseDirectory(event.sender, pick, check => chooseLocally(pick, check));
  });
  const chooseLocally = async (pick: () => Promise<string | null>, check: () => void) => {
    const selected = await pick();
    check();
    if (selected === null) {
      return { canceled: true as const, state: legacyWechatChannelSettings(readWechatChannelSettings()) };
    }
    try {
      return {
        canceled: false as const,
        state: legacyWechatChannelSettings(writeWechatWorkingDir(selected)),
      };
    } catch (error) {
      log.warn('failed to save user-picked personal WeChat working directory', {
        errorCode:
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : 'UNKNOWN',
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      throw new Error('WECHAT_WORKING_DIR_UPDATE_FAILED');
    }
  };
  ipcMain.handle('wechatBot:reset-working-directory', async (event) => {
    assertTrustedAppRendererEvent(event);
    try {
      return legacyWechatChannelSettings(
        await runWechat('wechatBot:reset-working-directory') as ReturnType<typeof readWechatChannelSettings>,
      );
    } catch {
      throw new Error('WECHAT_WORKING_DIR_UPDATE_FAILED');
    }
  });
  registerCloudDomainCall('wechatBot:get-channel-settings', () =>
    regionalClientGate.run('wechat', () => legacyWechatChannelSettings(readWechatChannelSettings())));
  registerCloudDomainCall('wechatBot:reset-working-directory', async () => {
    try {
      return legacyWechatChannelSettings(
        await runWechat('wechatBot:reset-working-directory') as ReturnType<typeof readWechatChannelSettings>,
      );
    } catch {
      throwIpcError('INTERNAL', 'WECHAT_WORKING_DIR_UPDATE_FAILED');
    }
  });
  registerCloudDomainCall(CLOUD_WECHAT_WORKING_DIR_SET, (selected) => {
    if (typeof selected !== 'string' || selected.length > 4096)
      throwIpcError('INVALID_PARAMS', 'a directory path is required');
    return regionalClientGate.run('wechat', () => {
      try {
        return legacyWechatChannelSettings(writeWechatWorkingDir(selected as string));
      } catch {
        throwIpcError('INVALID_PARAMS', 'WECHAT_WORKING_DIR_INVALID');
      }
    });
  });

  bindingStore.onChange((event) => {
    const channel = event.identity.channel;
    const userId = event.identity.userId;

    if (event.prevValue && event.prevValue !== event.value) {
      try {
        getImOrchestrator(channel)?.detachFromSession(event.prevValue);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`${channel} cleanup hook on detach failed (non-fatal): ${msg}`);
      }
    }

    if (!isHostClientMode()) broadcastToAllWindows('binding:changed', {
      sessionId: event.value,
      attached: event.value !== null,
      channel,
      userId,
    });
  });

  if (!isHostClientMode()) ipcMain.handle('binding:resolve-session', async (_e, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) {
      return { attached: false };
    }
    const identity = bindingStore.findByTarget(sessionId);
    if (!identity) return { attached: false, identity: null, displayName: null };
    const displayName = getAuthState().user?.name ?? null;
    return { attached: true, identity, displayName };
  });

  if (!isHostClientMode()) ipcMain.handle('binding:list-attached', async () => {
    return { sessionIds: bindingStore.listAttachedTargets() };
  });

  const reconnectFeishu = routePersonalImCall('feishuBot:reconnect', () =>
    connectionLifecycle.runWhileStarted(() => feishuIm.reconnect()));
  ipcMain.handle('feishuBot:reconnect', (event) => {
    assertTrustedAppRendererEvent(event);
    return reconnectFeishu(undefined);
  });

  if (!isHostClientMode()) ipcMain.handle('binding:revoke', async (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new Error('sessionId required');
    }
    const identity = bindingStore.findByTarget(sessionId);
    if (!identity) {
      return { ok: true, alreadyDetached: true };
    }
    const detached = await executeDetach(identity, 'desktop-revoke');
    if (!detached.wasAttached) {
      return { ok: true, alreadyDetached: true };
    }
    const orchestrator = getImOrchestrator(identity.channel);
    if (orchestrator) {
      try {
        await orchestrator.adapter.im.sendText(
          identity.userId,
          orchestrator.adapter.ui.slash.detachedByRevoke,
          { threadTs: identity.scopeKey },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`binding:revoke ${identity.channel} notify failed (non-fatal): ${msg}`);
      }
    }
    return { ok: true, alreadyDetached: false };
  });

}

async function initializeImConnection(): Promise<void> {
  if (isHostClientMode()) {
    await bindingStore.preload(readClientImBindings);
    activateImAccountBoundary();
    await Promise.all([localIm()?.init(), regionalClientGate.startLocal(), startLocalTeammates()]);
    return;
  }
  await reconcileOwnerScopedImWorkingDirs();
  try {
    await bindingStore.preload();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`bindingStore.preload failed (non-fatal): ${msg}`);
  }
  await backfillPersonalFeishuSessions(getDbClient().drizzle, log);
  try {
    await getDbClient()
      .drizzle.update(sessions)
      .set({ workspaceKind: 'dialogue' })
      .where(and(eq(sessions.source, 'discord'), ne(sessions.workspaceKind, 'dialogue')));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`discord sessions workspaceKind backfill failed (non-fatal): ${msg}`);
  }
  activateImAccountBoundary();
  await Promise.all([localIm()?.init(), regionalClientGate.startLocal(), startLocalTeammates()]);
}

export async function startRegionalLocal(): Promise<void> {
  if (regionalClientGate.phase() !== 'local' || !connectionLifecycle.isStarted()) return;
  await Promise.all([regionalClientGate.startLocal(), startLocalTeammates()]);
}

function startLocalTeammates() {
  if (regionalClientGate.isAttachedArmed() && regionalClientGate.phase() !== 'local') return;
  if (!regionalClientGate.enabled() || regionalClientGate.phase() === 'local') return startBotImConnections();
}

function localIm() {
  if (regionalClientGate.enabled() || regionalClientGate.isAttachedArmed()) return isHostClientMode() ? null : nonRegionalIm;
  return isHostClientMode() ? clientModeIm : im;
}

export function enableRegionalClientHandoff(
  ports: Pick<RegionalClientPorts, 'identity' | 'lifetime' | 'control' | 'proxy'>,
): void {
  const secret = (name: string) => () => ownerScopedImSecrets.read(name)?.trim() || null;
  const fullPorts: RegionalClientPorts = {
    ...ports,
    teammates: { ...regionalTeammates, start: startBotImConnections },
    personal: [
      { platform: 'dingtalk', identity: secret('dingtalk-bot-app-key'), start: () => dingtalkIm.init(true), close: () => dingtalkIm.dispose(true) },
      { platform: 'wecom', identity: secret('wecom-bot-id'), start: () => wecomIm.init(true), close: () => wecomIm.dispose(true) },
      { platform: 'wechat', identity: () => 'personal', start: () => wechatIm.init(), close: () => wechatIm.dispose() },
    ],
    imStarted: () => connectionLifecycle.isStarted(),
    serialize: operation => connectionLifecycle.exclusive(operation),
    quiesce: async () => {
      wechatIm.cancelAuthorization();
      cancelLocalWecomTeammateRegistration();
      await quiesceRegionalSessions(listImOrchestrators());
    },
  };
  if (regionalClientGate.enabled()) regionalClientGate.rebind(fullPorts);
  else regionalClientGate.enable(fullPorts);
}

async function reconcileOwnerScopedImWorkingDirs(): Promise<void> {
  const db = getDbClient().drizzle;
  const feishuAdapter = getImOrchestrator('feishu')?.adapter;
  const discordAdapter = getImOrchestrator('discord')?.adapter;
  const telegramAdapter = getImOrchestrator('telegram')?.adapter;
  const wechatAdapter = getImOrchestrator('wechat')?.adapter;

  try {
    if (feishuAdapter) {
      const rows = await db
        .select({
          id: sessions.id,
          workingDir: sessions.workingDir,
          botContextId: sessions.feishuBotAppId,
        })
        .from(sessions)
        .where(eq(sessions.source, 'feishu'));
      for (const row of rows) {
        if (!row.botContextId) continue;
        if (
          row.workingDir &&
          !row.workingDir.replace(/\\/g, '/').endsWith(`/im-working-dir/${row.botContextId}`)
        ) {
          continue;
        }
        const scoped = feishuAdapter.sessions.ensureWorkingDir(row.botContextId);
        if (row.workingDir === scoped) continue;
        await db.update(sessions).set({ workingDir: scoped }).where(eq(sessions.id, row.id));
      }
    }

    if (discordAdapter) {
      const rows = await db
        .select({
          id: sessions.id,
          workingDir: sessions.workingDir,
          botContextId: sessions.imBotContextId,
          imUserId: sessions.imUserId,
        })
        .from(sessions)
        .where(eq(sessions.source, 'discord'));
      for (const row of rows) {
        if (!row.botContextId) continue;
        const scoped = discordAdapter.sessions.ensureWorkingDir(row.botContextId, row.imUserId ?? undefined);
        if (row.workingDir === scoped) continue;
        await db.update(sessions).set({ workingDir: scoped }).where(eq(sessions.id, row.id));
      }
    }

    if (telegramAdapter) {
      const rows = await db
        .select({
          id: sessions.id,
          workingDir: sessions.workingDir,
          botContextId: sessions.imBotContextId,
        })
        .from(sessions)
        .where(eq(sessions.source, 'telegram'));
      for (const row of rows) {
        if (!row.botContextId) continue;
        const managedTail = path.join('im-working-dir', `telegram-${row.botContextId}`);
        if (
          row.workingDir &&
          !row.workingDir.endsWith(`${path.sep}${managedTail}`) &&
          !row.workingDir.endsWith(`/${managedTail}`)
        ) {
          continue;
        }
        const scoped = telegramAdapter.sessions.ensureWorkingDir(row.botContextId);
        if (row.workingDir === scoped) continue;
        await db.update(sessions).set({ workingDir: scoped }).where(eq(sessions.id, row.id));
      }
    }

    if (wechatAdapter) {
      const rows = await db
        .select({
          id: sessions.id,
          workingDir: sessions.workingDir,
          botContextId: sessions.imBotContextId,
        })
        .from(sessions)
        .where(eq(sessions.source, 'wechat'));
      for (const row of rows) {
        if (!row.botContextId) continue;
        const scoped = wechatAdapter.sessions.ensureWorkingDir(row.botContextId);
        if (row.workingDir === scoped) continue;
        await db.update(sessions).set({ workingDir: scoped }).where(eq(sessions.id, row.id));
      }
    }
  } catch (err) {
    log.warn('IM owner-scoped working-dir reconciliation failed (non-fatal)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

let desktopWechatLifetime = new AbortController();
function captureDesktopWechatScope(snapshot = false, signalOverride?: AbortSignal) {
  const signal = signalOverride ?? (snapshot ? new AbortController().signal : desktopWechatLifetime.signal);
  return captureDomesticImOwnership({
    owner: activeOwnerScopeKey,
    profileHoldGeneration: () => captureImAccountGeneration() ?? (snapshot ? 0 : -1),
    captureLease: (instance, holder) => ({
      ...instance, holder, signal,
      assertCurrent: () => assertOwnerScopeSettledForWrite(instance.owner),
    }),
  }, 'desktop', 'wechat', 'personal');
}

let retiringProfile = false;
const connectionLifecycle = createSerializedConnectionLifecycle({
  startConnection: initializeImConnection,
  beforeStopConnection: async () => {
    const closingGeneration = captureImAccountGeneration();
    deactivateImAccountBoundary();
    if (closingGeneration !== null) {
      await waitForImAccountGenerationIdle(closingGeneration);
    }
    await Promise.all(listImOrchestrators().map(async (orchestrator) => {
      try {
        await orchestrator.disposeAllSessions();
      } catch (err) {
        if (retiringProfile) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`disposeAllSessions channel=${orchestrator.channel} failed: ${msg}`);
      }
    }));
  },
  stopConnection: async (reason) => {
    const requireClosed = reason === 'profile-handover';
    let transportsClosed = false;
    try {
      try {
        await stopBotImConnections(requireClosed);
      } finally {
        await Promise.all([
          localIm()?.dispose(requireClosed),
          regionalClientGate.phase() === 'local'
            ? regionalClientGate.retireLocal()
            : regionalClientGate.closeLocal(),
        ]);
      }
      transportsClosed = true;
    } finally {
      if (!requireClosed || transportsClosed) {
        bindingStore.resetRuntime();
        await resetTelegramGroupContextCursors({ clearPersisted: reason === 'account-deletion' });
        await resetChannelGroupContextCursors({ clearPersisted: reason === 'account-deletion' });
      }
    }
  },
  onStartError: (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`IM connection start failed: ${msg}`);
  },
});

configureImAccountScope({
  capture: captureImAccountGeneration,
  isCurrent: (token) => typeof token === 'number' && isImAccountGenerationCurrent(token),
  run: (token, operation) => {
    if (typeof token !== 'number') {
      return Promise.reject(new Error('[IM_NOT_READY] Invalid IM account generation'));
    }
    return connectionLifecycle.runWhileStarted(async () => {
      if (!isImAccountGenerationCurrent(token)) {
        throw new Error('[IM_NOT_READY] IM account changed before operation ran');
      }
      return operation();
    });
  },
});

export async function prepareImDefaultSettingsChange(
  channel: ImDefaultSettingsChannel | undefined,
): Promise<PreparedImDefaultSettingsChange | null> {
  return prepareImDefaultSettingsChangeWith({
    readOrchestratorConfig: source => getImOrchestrator(source)?.adapter.config,
    captureOwnerEpoch: captureSessionRuntimeControlOwnerEpoch,
    ownerEpochMatches: sessionRuntimeControlOwnerEpochMatches,
    getDbClient,
    log,
  }, channel);
}

export async function backfillImDefaultRoutesAtStartup(): Promise<void> {
  await backfillLegacyImDefaultRoutesAtStartup(
    IM_DEFAULT_SETTINGS_CHANNELS.flatMap((source) => {
      const config = getImOrchestrator(source)?.adapter.config;
      return config ? [{ source, config }] : [];
    }),
    getDbClient(),
  );
}

export function startImConnection(): void {
  if (retiringProfile) return;
  if (connectionLifecycle.isStarted()) {
    log.info('startImConnection: already started, skip');
    return;
  }

  if (isUpdateRelaunchImminent()) {
    log.info(
      `startImConnection: skip (update relaunch imminent, updateService status=${getUpdateStatus()}); will connect on next cold boot`,
    );
    return;
  }

  log.info('startImConnection: kicking off im.init()');
  if (!isHostClientMode()) void backfillImDefaultRoutesAtStartup();
  if (desktopWechatLifetime.signal.aborted) desktopWechatLifetime = new AbortController();
  connectionLifecycle.start();
}

export async function stopImConnection(reason: string): Promise<void> {
  desktopWechatLifetime.abort();
  if (reason === 'profile-handover') retiringProfile = true;
  const drain = retiringProfile ? beginBotImRetirement() : undefined;
  clearPluginImPairingCandidates();
  log.info(`stopImConnection: reason=${reason}`);
  const closingGeneration = captureImAccountGeneration();
  deactivateImAccountBoundary();
  if (closingGeneration !== null) {
    await waitForImAccountGenerationIdle(closingGeneration);
  }
  await drain;
  await connectionLifecycle.stop(retiringProfile ? 'profile-handover' : reason);
}
