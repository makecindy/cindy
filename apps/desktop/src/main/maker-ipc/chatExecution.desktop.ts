import { lstat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { eq } from 'drizzle-orm';
import { t } from '../i18n.desktop.js';
import { getDbClient } from '../localDb/client/current.js';
import { botGroupMembers, botGroups } from '../localDb/schema.js';
import { readPersistedInputSenderTask, readPersistedReplyText, type BotGroupChatServiceDeps } from './botGroupChatService.js';
import { GroupToolAuthorizationError, registerGroupToolAuthority } from './botGroupToolAuthorization.js';
import type { ChatExecutionCorePorts } from './chatExecutionCore.js';
import { prepareChatReplyFiles } from './chatServerReplyFiles.js';
import { prepareChatReplyImages } from './chatServerReplyImages.js';
import { chatServerAssistantSessions, chatServerTaskCards } from './chatServerWorkspaces.js';

type DesktopExecutionPorts = Pick<ChatExecutionCorePorts, 'deviceName' | 'ensureLaneRoom' | 'joinLaneRoom'
  | 'prepareReplyFiles' | 'prepareReplyImages' | 'statFile' | 'translate' | 'taskCardStore' | 'assistantSessionStore'
  | 'storedReply' | 'inputSender' | 'registerToolAuthority' | 'denyTool'>;

export function desktopChatExecutionPorts(
  deps: BotGroupChatServiceDeps,
  baseUrl: string,
  selfId: () => string,
  current: () => boolean,
): DesktopExecutionPorts {
  return {
    async ensureLaneRoom(room, localBotIds) {
      const client = getDbClient();
      const [localRow] = await client.drizzle.select({ id: botGroups.id }).from(botGroups).where(eq(botGroups.id, room.id)).limit(1);
      const botIds = localBotIds();
      if (!current()) throw new Error('OWNER_CHANGED');
      if (!localRow) await client.tx('botGroups.create', { groupId: room.id, name: room.name, botIds, now: Date.now() });
    },
    joinLaneRoom: (roomId, botId) => getDbClient().drizzle.insert(botGroupMembers).values({
      groupId: roomId, botId, position: 0, lastSeenSequence: 0, joinedAt: Date.now(),
    }).onConflictDoNothing(),
    deviceName: () => hostname(),
    prepareReplyFiles: (...args) => prepareChatReplyFiles(...args),
    prepareReplyImages: (...args) => prepareChatReplyImages(...args),
    statFile: file => lstat(file),
    translate: key => t(key),
    taskCardStore: () => chatServerTaskCards(baseUrl, selfId(), current),
    assistantSessionStore: () => chatServerAssistantSessions(baseUrl, selfId(), current),
    storedReply: (...args) => readPersistedReplyText(...args),
    inputSender: (...args) => (deps.readInputSenderTask ?? readPersistedInputSenderTask)(...args),
    registerToolAuthority: (...args) => registerGroupToolAuthority(...args),
    denyTool: () => new GroupToolAuthorizationError(),
  };
}
