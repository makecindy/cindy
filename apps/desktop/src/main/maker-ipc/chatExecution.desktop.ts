import { lstat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { t } from '../i18n.desktop.js';
import { getDbClient } from '../localDb/client/current.js';
import { ensureBotGroupLaneRoom, joinBotGroupLaneRoom } from '../localDb/ipc/botGroupLaneRoom.js';
import { readPersistedInputSenderTask, readPersistedReplyText, type BotGroupChatServiceDeps } from './botGroupChatService.js';
import { GroupToolAuthorizationError, registerGroupToolAuthority } from './botGroupToolAuthorization.js';
import type { ChatExecutionCorePorts } from './chatExecutionCore.js';
import { prepareChatReplyFiles } from './chatServerReplyFiles.js';
import { prepareChatReplyImages } from './chatServerReplyImages.js';
import { chatServerAssistantSessions, chatServerTaskCards } from './chatServerWorkspaces.js';
import { createGroupBotSettingsPort } from './groupBotSettingsStore.js';

type DesktopExecutionPorts = Pick<ChatExecutionCorePorts, 'deviceName' | 'ensureLaneRoom' | 'joinLaneRoom'
  | 'prepareReplyFiles' | 'prepareReplyImages' | 'statFile' | 'translate' | 'taskCardStore' | 'assistantSessionStore'
  | 'storedReply' | 'inputSender' | 'registerToolAuthority' | 'denyTool' | 'groupBotSettings'>;

export function desktopChatExecutionPorts(
  deps: BotGroupChatServiceDeps,
  baseUrl: string,
  selfId: () => string,
  current: () => boolean,
): DesktopExecutionPorts {
  return {
    ensureLaneRoom: (room, localBotIds) => ensureBotGroupLaneRoom(getDbClient(), room, localBotIds, () => {
      if (!current()) throw new Error('OWNER_CHANGED');
    }),
    joinLaneRoom: (roomId, botId) => joinBotGroupLaneRoom(getDbClient(), roomId, botId),
    deviceName: () => hostname(),
    prepareReplyFiles: (...args) => prepareChatReplyFiles(...args),
    prepareReplyImages: (...args) => prepareChatReplyImages(...args),
    statFile: file => lstat(file),
    translate: key => t(key),
    taskCardStore: () => chatServerTaskCards(baseUrl, selfId(), current),
    assistantSessionStore: () => chatServerAssistantSessions(baseUrl, selfId(), current),
    storedReply: (...args) => readPersistedReplyText(...args),
    inputSender: (...args) => (deps.readInputSenderTask ?? readPersistedInputSenderTask)(...args),
    registerToolAuthority: (sessionId, authority, clientId) => registerGroupToolAuthority(sessionId, authority, clientId),
    denyTool: () => new GroupToolAuthorizationError(),
    groupBotSettings: createGroupBotSettingsPort(),
  };
}
