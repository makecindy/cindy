import { assertDesktopImWritable } from '../clientImControl.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { parseBotImConnectionAddInput } from './botImConnectionAddCore';
import { BrowserWindow, ipcMain } from 'electron';
import { eq } from 'drizzle-orm';
import { createLogger } from '../../logger';
import { getDbClient } from '../../localDb/client/current';
import { archiveBotChannelLanes } from '../../localDb/ipc/bots';
import { botProfiles } from '../../localDb/schema';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../../security/trustedAppRenderer';
import { throwIpcError } from '../../utils/ipcValidate';
import { isIpcError } from '../../../shared/ipc-errors';
import { clearDirectDeliveries, directDeliveryDirectory } from '../imessage/directDelivery';
import { ownerScopedImSecrets } from '../ownerScopedStorage';
import { readWechatChannelSettings, writeWechatCompanionBinding } from '../wechat/channelSettings';
import {
  BOT_IM_CONNECTION_CHANGED_EVENT, PERSONAL_FEISHU_CONNECTION_ID, PLUGIN_IM_GROUP_TOOLS_SUPPORTED, isBotImGroupChatId,
  type BotImConnectionLanesPayload, type BotImConnectionListPayload, type BotImConnectionRecord,
} from '../../../shared/botImConnection';
import { isBotImConnectionId, listBotImConnectionsForBot, readBotImConnection, secretKeyPrefixFor, updateBotImConnectionRecord } from './botImConnectionStore';
import { createTeammateImRuntime, IDENTITY_SECRET_KEY, type BotImConnectionRuntimeDeps as TeammateImRuntimeDeps } from './botImConnectionRuntimeCore';
import { regionalClientGate, regionalPlatformOf } from '../regionalClientHandoff.js';
import { archiveBotImConnectionLane, listBotImConnectionLanes, resetBotImConnectionLane } from './botImLaneRuntime';

export type { BotImSettingsIdentity, BotImConnectionAddOptions, BotImTransportInstance } from './botImConnectionRuntimeCore';
export { SECRET_KEYS_BY_CHANNEL, IDENTITY_SECRET_KEY } from './botImConnectionRuntimeCore';

export interface BotImConnectionRuntimeDeps extends TeammateImRuntimeDeps {
  pluginConnections?: {
    list(botId?: string): NonNullable<BotImConnectionListPayload['pluginConnections']>;
    pairingCandidates(): NonNullable<BotImConnectionListPayload['pluginPairingCandidates']>;
    bind(input: unknown): Promise<void>;
    has(id: string): boolean;
    unbind(id: string): Promise<void>;
    unbindForBot(botId: string): Promise<void>;
    lanes(id: string): Promise<BotImConnectionLanesPayload>;
    manageLane(id: string, sessionId: string, action: 'reset' | 'archive'): Promise<BotImConnectionLanesPayload>;
  };
}

let pluginConnections: BotImConnectionRuntimeDeps['pluginConnections'];

export async function readBotProfileStatus(botId: string): Promise<string | null> {
  const [row] = await getDbClient()
    .drizzle.select({ status: botProfiles.status })
    .from(botProfiles)
    .where(eq(botProfiles.id, botId))
    .limit(1);
  return row?.status ?? null;
}

const runtime = createTeammateImRuntime({
  log: createLogger('im:bot-connections'),
  activeOwnerScopeKey, isAppSessionBoundaryPending,
  captureWriter: () => {
    const owner = activeOwnerScopeKey();
    return () => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
    };
  },
  assertWritable: (channel) => {
    assertDesktopImWritable(channel);
    if (channel) regionalClientGate.assert(channel);
  },
  credentials: ownerScopedImSecrets, readBotProfileStatus,
  archiveLanes: routeKeyPrefix => archiveBotChannelLanes({ routeKeyPrefix }),
  directDeliveryDirectory, clearDirectDeliveries, readWechatChannelSettings,
  writeWechatBinding: (botId, check) => writeWechatCompanionBinding(botId, undefined, check),
  updateRoutingIdentity: (id, botContextId, check) => { check(); return updateBotImConnectionRecord(id, { botContextId }); },
  pluginConnectionViews: botId => pluginConnections ? {
    pluginConnections: pluginConnections.list(botId),
    pluginPairingCandidates: pluginConnections.pairingCandidates(),
    pluginGroupToolsSupported: PLUGIN_IM_GROUP_TOOLS_SUPPORTED,
  } : {},
  unbindPluginConnectionsForBot: async botId => { await pluginConnections?.unbindForBot(botId); },
  onConnectionsChanged(payload) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!isTrustedAppRendererWindow(win)) continue;
      try {
        win.webContents.send(BOT_IM_CONNECTION_CHANGED_EVENT, payload);
      } catch {
      }
    }
  },
  onWechatSettingsChanged(settings) {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('wechatBot:channel-settings-changed', settings);
    }
  },
});

export const {
  regionalTeammates, beginBotImRetirement, buildBotImConnectionListPayload,
  startBotImConnections, getBotIMessageDirectTarget, getBotIMessageLaneTarget,
  getBotImConnectionOrchestrator, getBotFeishuTransport, findBotImConnectionByIdentity,
  assertBotImConnectionAddable, listTeammateIMessageGroups,
  configureTeammateIMessageGroup, getBotIMessageConfig, updateBotIMessageConfig,
  listBotImConnectionGroups, setBotImConnectionGroupMode, listBotImDiscordChannels,
  setBotImDiscordChannelAccess, setBotImFeishuReplySetting, stopBotImConnections,
  __testing,
} = runtime;

export const broadcastBotImConnectionsChanged = runtime.broadcast;

const regionalScope = (channel: () => string | null | undefined) => regionalClientGate.enabled() ? channel() ?? null : null;
export function configureBotImConnectionRuntime({ pluginConnections: plugins, ...next }: BotImConnectionRuntimeDeps): void {
  pluginConnections = plugins;
  runtime.configureBotImConnectionRuntime({
    ...next,
    create: record => regionalClientGate.wrapTeammate(record.channel, next.create(record), () =>
      ownerScopedImSecrets.read(`${secretKeyPrefixFor(record.id)}${IDENTITY_SECRET_KEY[record.channel]}`)?.trim() || null),
  });
}
export const addBotImConnection: typeof runtime.addBotImConnection = (input, options) =>
  regionalClientGate.run(regionalScope(() => input.channel), () => runtime.addBotImConnection(input, options));
export const removeBotImConnection = (id: string) =>
  regionalClientGate.run(regionalScope(() => readBotImConnection(id)?.channel), () => runtime.removeBotImConnection(id));
export const setWechatCompanionBinding: typeof runtime.setWechatCompanionBinding = (...args) =>
  regionalClientGate.run('wechat', () => runtime.setWechatCompanionBinding(...args));
export const removeBotImConnectionsForBot = (botId: string) =>
  regionalClientGate.run(regionalScope(() => readWechatChannelSettings().companionBotId === botId
    || listBotImConnectionsForBot(botId).some(record => regionalPlatformOf(record.channel))
    || [...runtime.instances.values()].some(live => live.record.botId === botId && regionalPlatformOf(live.record.channel))
    ? 'wechat' : null),
  () => runtime.removeBotImConnectionsForBot(botId));
export { parseBotImConnectionAddInput };

const laneOptions = () => ({ knownGroups: (record: BotImConnectionRecord) => runtime.listKnownGroups(record) });
const resetBuiltInLane = regionalTeammates.guard((id: string, sessionId: string) =>
  resetBotImConnectionLane(id, sessionId, laneOptions()));
const archiveBuiltInLane = regionalTeammates.guard((id: string, sessionId: string) =>
  archiveBotImConnectionLane(id, sessionId, laneOptions()));

export const listBotImConnectionLanesForSettings = (id: string) =>
  pluginConnections?.has(id) ? pluginConnections.lanes(id) : listBotImConnectionLanes(id, laneOptions());
export const resetBotImConnectionLaneForSettings = (id: string, sessionId: string) =>
  pluginConnections?.has(id)
    ? pluginConnections.manageLane(id, sessionId, 'reset') : resetBuiltInLane(id, sessionId);

let ipcRegistered = false;
export function registerBotImConnectionIpc(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  ipcMain.handle('botImConnection:list', (e) => {
    assertTrustedAppRendererEvent(e);
    return buildBotImConnectionListPayload();
  });
  ipcMain.handle('botImConnection:add', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    if (payload?.channel === 'plugin') {
      if (!pluginConnections) throwIpcError('UNSUPPORTED_CAPABILITY', 'IM_PLUGIN_BINDING_UNAVAILABLE');
      return pluginConnections.bind(payload).then(() => buildBotImConnectionListPayload());
    }
    return addBotImConnection(parseBotImConnectionAddInput(payload));
  });
  ipcMain.handle('botImConnection:get-imessage-config', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    if (!isBotImConnectionId(payload?.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return getBotIMessageConfig(payload.id);
  });
  ipcMain.handle('botImConnection:update-imessage-config', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    if (!isBotImConnectionId(payload?.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return updateBotIMessageConfig(payload.id, payload.config);
  });
  ipcMain.handle('botImConnection:remove', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (pluginConnections?.has(id)) {
      return pluginConnections.unbind(id).then(() => ({ ...buildBotImConnectionListPayload(), archivedSessionIds: [] }));
    }
    return removeBotImConnection(id);
  });
  ipcMain.handle('botImConnection:list-groups', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return listBotImConnectionGroups(id);
  });
  ipcMain.handle('botImConnection:list-discord-channels', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return listBotImDiscordChannels(id);
  });
  ipcMain.handle('botImConnection:set-discord-channel-access', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; access?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return setBotImDiscordChannelAccess(p.id, p.access);
  });
  ipcMain.handle('botImConnection:set-feishu-reply-setting', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; setting?: unknown; enabled?: unknown };
    if (p.id !== PERSONAL_FEISHU_CONNECTION_ID && !isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (typeof p.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled is invalid');
    if (p.setting !== 'progressCard' && p.setting !== 'reactions' && p.setting !== 'directTopics') throwIpcError('INVALID_PARAMS', 'setting is invalid');
    return setBotImFeishuReplySetting({ id: p.id, setting: p.setting, enabled: p.enabled });
  });
  ipcMain.handle('botImConnection:set-group-activation', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; chatId?: unknown; mode?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (!isBotImGroupChatId(p.chatId)) {
      throwIpcError('INVALID_PARAMS', 'chatId is invalid');
    }
    const mode = p.mode === 'always' ? 'always' : 'mention';
    return setBotImConnectionGroupMode(p.id, p.chatId, mode);
  });
  ipcMain.handle('botImConnection:list-lanes', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const id = (payload as { id?: unknown } | null)?.id;
    if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    return listBotImConnectionLanesForSettings(id);
  });
  ipcMain.handle('botImConnection:reset-lane', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; sessionId?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (typeof p.sessionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(p.sessionId)) {
      throwIpcError('INVALID_PARAMS', 'sessionId is invalid');
    }
    return resetBotImConnectionLaneForSettings(p.id, p.sessionId);
  });
  ipcMain.handle('botImConnection:archive-lane', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    const p = (payload ?? {}) as { id?: unknown; sessionId?: unknown };
    if (!isBotImConnectionId(p.id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
    if (typeof p.sessionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(p.sessionId)) {
      throwIpcError('INVALID_PARAMS', 'sessionId is invalid');
    }
    const operation = pluginConnections?.has(p.id)
      ? pluginConnections.manageLane(p.id, p.sessionId, 'archive') : archiveBuiltInLane(p.id, p.sessionId);
    return operation.catch((error: unknown) => {
      if (isIpcError(error)) throw error;
      if (error instanceof Error && (error.message === 'ARCHIVE_CAPACITY_REACHED' || error.message === 'OWNER_CHANGED')) {
        throwIpcError('PRECONDITION_FAILED', error.message);
      }
      throwIpcError('INTERNAL', 'LANE_ARCHIVE_FAILED');
    });
  });
}
