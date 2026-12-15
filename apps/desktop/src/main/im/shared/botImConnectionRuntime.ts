import { assertDesktopImWritable } from '../clientImControl.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { parseBotImConnectionAddInput } from './botImConnectionAddCore';
import { BrowserWindow, ipcMain } from 'electron';
import { eq } from 'drizzle-orm';
import { createLogger } from '../../logger';
import { getDbClient } from '../../localDb/client/current';
import { archiveBotChannelLanes } from '../../localDb/ipc/bots';
import { botProfiles } from '../../localDb/schema';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { throwIpcError } from '../../utils/ipcValidate';
import { isIpcError } from '../../../shared/ipc-errors';
import { clearDirectDeliveries, directDeliveryDirectory } from '../imessage/directDelivery';
import { ownerScopedImSecrets } from '../ownerScopedStorage';
import { readWechatChannelSettings, writeWechatCompanionBinding } from '../wechat/channelSettings';
import { BOT_IM_CONNECTION_CHANGED_EVENT, PERSONAL_FEISHU_CONNECTION_ID, isBotImGroupChatId, type BotImConnectionRecord } from '../../../shared/botImConnection';
import { isBotImConnectionId, listBotImConnectionsForBot, readBotImConnection, secretKeyPrefixFor, updateBotImConnectionRecord } from './botImConnectionStore';
import { createTeammateImRuntime, IDENTITY_SECRET_KEY, type BotImConnectionRuntimeDeps } from './botImConnectionRuntimeCore';
import { regionalClientGate, regionalPlatformOf } from '../regionalClientHandoff.js';
import { archiveBotImConnectionLane, listBotImConnectionLanes, resetBotImConnectionLane } from './botImLaneRuntime';

export type { BotImSettingsIdentity, BotImConnectionRuntimeDeps, BotImConnectionAddOptions, BotImTransportInstance } from './botImConnectionRuntimeCore';
export { SECRET_KEYS_BY_CHANNEL, IDENTITY_SECRET_KEY } from './botImConnectionRuntimeCore';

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
  onConnectionsChanged(payload) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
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

/**
 * 账号边界: 立刻中止伙伴连接里在途的入站下载。
 *
 * 伙伴连接各有一份自己的传输层实例, 设置页那份单例的中止覆盖不到它们。
 * 不中止的话登出／换号时序列化账号作用域要等这段下载跑完(最长 30s / 30MiB),
 * 事件最后又会被账号门丢弃 —— 白等, 还可能留下没人认领的写入。
 */
export function abortBotImInboundDownloads(): void {
  for (const live of runtime.instances.values()) {
    if (live.transport.kind === 'dingtalk') live.transport.im.abortInboundDownloads();
  }
}

const regionalScope = (channel: () => string | null | undefined) => regionalClientGate.enabled() ? channel() ?? null : null;
export function configureBotImConnectionRuntime(next: BotImConnectionRuntimeDeps): void {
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
    || listBotImConnectionsForBot(botId).some(record => regionalPlatformOf(record.channel)) ? 'wechat' : null),
  () => runtime.removeBotImConnectionsForBot(botId));
export { parseBotImConnectionAddInput };

const laneOptions = () => ({ knownGroups: (record: BotImConnectionRecord) => runtime.listKnownGroups(record) });
export const listBotImConnectionLanesForSettings = (id: string) => listBotImConnectionLanes(id, laneOptions());
export const resetBotImConnectionLaneForSettings = regionalTeammates.guard((id: string, sessionId: string) =>
  resetBotImConnectionLane(id, sessionId, laneOptions()));
const archiveLane = regionalTeammates.guard((id: string, sessionId: string) => archiveBotImConnectionLane(id, sessionId, laneOptions()));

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
    if (p.setting !== 'progressCard' && p.setting !== 'reactions') throwIpcError('INVALID_PARAMS', 'setting is invalid');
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
    return archiveLane(p.id, p.sessionId).catch((error: unknown) => {
      if (isIpcError(error)) throw error;
      if (error instanceof Error && (error.message === 'ARCHIVE_CAPACITY_REACHED' || error.message === 'OWNER_CHANGED')) {
        throwIpcError('PRECONDITION_FAILED', error.message);
      }
      throwIpcError('INTERNAL', 'LANE_ARCHIVE_FAILED');
    });
  });
}
