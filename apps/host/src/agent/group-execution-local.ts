import { lstat } from 'node:fs/promises';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { botGroupAllLanesRouteKeyPrefix, botGroupLaneRouteKey, parseBotGroupIdFromRouteKey } from '@cindy/maker-shared/botGroupChat';
import { readHostDeviceName } from '../platform/machine-status.js';
import { createTaskImageDelivery } from '../../../desktop/src/main/cindy-media/taskImageDeliveryCore.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../../../desktop/src/main/device-link/broadcast-tap.js';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { chatErrorDiagnostic } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { ensureBotGroupLane, type BotGroupLanePorts } from '../../../desktop/src/main/localDb/ipc/botGroupLaneCore.js';
import { ensureBotGroupLaneRoom, joinBotGroupLaneRoom } from '../../../desktop/src/main/localDb/ipc/botGroupLaneRoom.js';
import { createGroupToolAuthorityRegistry, GroupToolDenial, type GroupToolAuthority } from '../../../desktop/src/main/maker-ipc/botGroupToolAuthorizationCore.js';
import type { ChatExecutionCorePorts } from '../../../desktop/src/main/maker-ipc/chatExecutionCore.js';
import { createChatReplyImagePreparer } from '../../../desktop/src/main/maker-ipc/chatServerReplyImagesCore.js';
import { prepareChatReplyFiles } from '../../../desktop/src/main/maker-ipc/chatServerReplyFiles.js';
import { chatServerAssistantSessions, chatServerAutoContinueRooms, chatServerTaskCards, chatServerWorkspaces } from '../../../desktop/src/main/maker-ipc/chatServerWorkspaces.js';
import { createGroupBotSettingsPort } from '../../../desktop/src/main/maker-ipc/groupBotSettingsStore.js';
import { readPersistedInputSenderTask, readPersistedReplyText } from '../../../desktop/src/main/maker-ipc/groupTaskPersistence.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import { createHostCompanionMedia } from './companion-media.js';

type LocalExecutionPorts = Pick<ChatExecutionCorePorts, 'deviceName' | 'ensureLaneRoom' | 'joinLaneRoom'
  | 'prepareReplyFiles' | 'prepareReplyImages' | 'statFile' | 'translate' | 'taskCardStore' | 'assistantSessionStore'
  | 'storedReply' | 'inputSender' | 'registerToolAuthority' | 'denyTool' | 'workspaces' | 'media' | 'groupBotSettings'>;

export function createHostGroupToolAuthority(translate: ChatExecutionCorePorts['translate']) {
  const deny = (temporary = false) => new GroupToolDenial(
    translate(temporary ? 'groupTools.verificationUnavailable' : 'groupTools.authorizationRequired'), temporary,
  );
  const registry = createGroupToolAuthorityRegistry(deny);
  const owners = new Map<string, GroupToolAuthority>();
  const key = (sessionId: string, clientId: string) => JSON.stringify([sessionId, clientId]);
  return {
    deny,
    registerGroupToolAuthority(sessionId: string, authority: GroupToolAuthority, clientId: string) {
      const input = key(sessionId, clientId);
      const release = registry.registerGroupToolAuthority(input, authority);
      owners.set(input, authority);
      return () => {
        release();
        if (owners.get(input) === authority) owners.delete(input);
      };
    },
    async authorizeOwnerAction(sessionId: string, clientId: string, botId?: string) {
      const input = key(sessionId, clientId);
      const authority = owners.get(input);
      if (!authority) throw deny();
      return registry.authorizeGroupTool(input, botId ?? authority.botId, 'owner-action');
    },
    reportTaskCreated(sessionId: string, clientId: string, task: Parameters<typeof registry.reportGroupTaskCreated>[1]) {
      registry.reportGroupTaskCreated(key(sessionId, clientId), task);
    },
    readOwnerSource(sessionId: string, clientId: string) {
      return registry.readGroupToolSource(key(sessionId, clientId));
    },
  };
}

export function createHostGroupExecutionLocal(ports: {
  owner: CurrentDbClientSnapshot;
  current: () => boolean;
  endpoint: string;
  actorId: string;
  userDataDir: string;
  request: ChatExecutionCorePorts['request'];
  translate: ChatExecutionCorePorts['translate'];
  authority: ReturnType<typeof createHostGroupToolAuthority>;
  lane: Omit<BotGroupLanePorts, 'captureOwner' | 'db'>;
  registeredProject: (dir: string) => Promise<string | null>;
  announceArchived?: (sessionId: string, ownerStamp?: DataOwnerPushStamp) => void;
  log?: ChatExecutionCorePorts['runtime']['log'];
}): LocalExecutionPorts & {
  ensureLane: ChatExecutionCorePorts['runtime']['ensureLane'];
  autoContinueRooms: ReturnType<typeof chatServerAutoContinueRooms>;
  archiveGroupLanes: (roomId: string) => Promise<string[]>;
  listActiveCloudLaneRoomIds: () => Promise<string[]>;
} {
  const current = () => ports.current() && getCurrentDbClientSnapshot() === ports.owner;
  const assertCurrent = () => { if (!current()) throw new Error('OWNER_CHANGED'); };
  const db = () => { assertCurrent(); return ports.owner.client; };
  const delivery = createTaskImageDelivery({
    ...hostMediaJournal, ingestMedia: (...args) => hostMediaIngest.ingestMedia(...args),
  });
  const prepareReplyImages = createChatReplyImagePreparer({
    blobStore: hostBlobStore, db, materializeTaskImageTextResult: (...args) => delivery.materializeTaskImageTextResult(...args),
  });
  return {
    deviceName: () => readHostDeviceName(),
    translate: key => ports.translate(key),
    ensureLaneRoom: (room, botIds) => ensureBotGroupLaneRoom(db(), room, botIds, assertCurrent),
    joinLaneRoom: (roomId, botId) => joinBotGroupLaneRoom(db(), roomId, botId),
    ensureLane: input => ensureBotGroupLane({
      ...ports.lane, db,
      captureOwner() { assertCurrent(); return { userDataDir: ports.userDataDir, assertCurrent }; },
    }, input, ports.registeredProject),
    statFile: file => { assertCurrent(); return lstat(file); },
    prepareReplyFiles: (...args) => { assertCurrent(); return prepareChatReplyFiles(...args); },
    prepareReplyImages: (...args) => { assertCurrent(); return prepareReplyImages(...args); },
    taskCardStore: () => chatServerTaskCards(ports.endpoint, ports.actorId, current),
    assistantSessionStore: () => chatServerAssistantSessions(ports.endpoint, ports.actorId, current),
    workspaces: () => chatServerWorkspaces(ports.endpoint, ports.actorId, current),
    autoContinueRooms: chatServerAutoContinueRooms(ports.endpoint, ports.actorId, current),
    media: createHostCompanionMedia((...args) => ports.request(...args), current, ports.endpoint),
    storedReply: (sessionId, clientId) => readPersistedReplyText(db(), sessionId, clientId),
    inputSender: (sessionId, clientId) => readPersistedInputSenderTask(db(), sessionId, clientId),
    registerToolAuthority: (...args) => { assertCurrent(); return ports.authority.registerGroupToolAuthority(...args); },
    denyTool: () => ports.authority.deny(),
    groupBotSettings: createGroupBotSettingsPort(() => { assertCurrent(); return ports.userDataDir; }),
    async archiveGroupLanes(roomId: string) {
      if (!current()) return [];
      const ownerScope = captureDataOwnerBroadcastScope();
      const mayAnnounce = () => current() && isDataOwnerBroadcastScopeCurrent(ownerScope);
      const { archivedSessionIds } = await db().tx('botGroups.archiveLanes', {
        routeKey: botGroupLaneRouteKey(roomId),
        routeKeyPrefix: botGroupAllLanesRouteKeyPrefix(roomId),
        botIds: null,
        now: Date.now(),
      });
      if (!archivedSessionIds.length || !mayAnnounce()) return archivedSessionIds;
      try {
        const archived = await db().drizzle.select({ id: sessions.id }).from(sessions)
          .where(and(inArray(sessions.id, archivedSessionIds), eq(sessions.status, 'archived')));
        for (const { id } of archived) {
          if (!mayAnnounce()) break;
          try { ports.announceArchived?.(id, ownerScope.ownerStamp); }
          catch (error) { ports.log?.warn('Host group lane archive notice failed', chatErrorDiagnostic(error)); }
        }
      } catch (error) { ports.log?.warn('Host group lane archive notice failed', chatErrorDiagnostic(error)); }
      return archivedSessionIds;
    },
    async listActiveCloudLaneRoomIds() {
      if (!current()) return [];
      const rows = await db().drizzle
        .select({ routeKey: botSessionLinks.routeKey })
        .from(botSessionLinks)
        .where(and(eq(botSessionLinks.role, 'group'), isNull(botSessionLinks.archivedAt)));
      const roomIds = new Set<string>();
      for (const row of rows) {
        if (!row.routeKey?.includes(':access:')) continue;
        const roomId = parseBotGroupIdFromRouteKey(row.routeKey);
        if (roomId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roomId)) {
          roomIds.add(roomId);
        }
      }
      return [...roomIds];
    },
  };
}
