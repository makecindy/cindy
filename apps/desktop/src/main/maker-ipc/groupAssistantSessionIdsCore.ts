import type {
  ChatAssistantSessionRecord,
  ChatLiveTaskCardRecord,
  ChatPendingTaskCardRecord,
  ChatPrivateTaskReturnRecord,
} from './chatServerWorkspaces.js';

export interface GroupAssistantSessionIdsSources {
  assistantActorId: string | null;
  selfDeviceId: string | null;
  isLocalBot: (botId: string) => boolean;
  readAssistantSessions: () => Record<string, ChatAssistantSessionRecord>;
  readTaskCards: () => Record<string, ChatLiveTaskCardRecord>;
  readPendingCards?: () => Record<string, ChatPendingTaskCardRecord>;
  readPrivateOpeners?: () => Record<string, ChatPrivateTaskReturnRecord>;
  getRevision?: () => number;
}

export interface CollectGroupAssistantSessionIdsParams extends GroupAssistantSessionIdsSources {
  roomId: string;
}

export type GroupAssistantSessionIdsLookup = (roomId: string) => string[];

const MAX_ASSISTANT_SESSION_IDS = 200;

interface IndexedGroupAssistantSnapshot {
  assistantsByRoom: Map<string, ChatAssistantSessionRecord[]>;
  cardsByRoom: Map<string, ChatLiveTaskCardRecord[]>;
  pendingByRoom: Map<string, Array<[string, ChatPendingTaskCardRecord]>>;
  openersByRoom: Map<string, Array<[string, ChatPrivateTaskReturnRecord]>>;
}

export function assistantKeyRoomId(key: string): string {
  const threadSep = key.indexOf(':thread:');
  return threadSep === -1 ? key : key.slice(0, threadSep);
}

function pushGrouped<T>(map: Map<string, T[]>, roomId: string | undefined, value: T): void {
  if (!roomId) return;
  const list = map.get(roomId);
  if (list) list.push(value);
  else map.set(roomId, [value]);
}

function loadSnapshot(sources: GroupAssistantSessionIdsSources): IndexedGroupAssistantSnapshot {
  const assistantsByRoom = new Map<string, ChatAssistantSessionRecord[]>();
  const cardsByRoom = new Map<string, ChatLiveTaskCardRecord[]>();
  const pendingByRoom = new Map<string, Array<[string, ChatPendingTaskCardRecord]>>();
  const openersByRoom = new Map<string, Array<[string, ChatPrivateTaskReturnRecord]>>();

  try {
    const assistants = sources.readAssistantSessions();
    for (const [key, record] of Object.entries(assistants)) {
      pushGrouped(assistantsByRoom, assistantKeyRoomId(key), record);
    }
  } catch {
  }

  try {
    const cards = sources.readTaskCards();
    for (const card of Object.values(cards)) {
      pushGrouped(cardsByRoom, card.roomId, card);
    }
  } catch {
  }

  if (sources.readPendingCards) {
    try {
      const pending = sources.readPendingCards();
      for (const entry of Object.entries(pending)) {
        const card = entry[1];
        pushGrouped(pendingByRoom, card.reply?.roomId ?? card.target?.roomId, entry);
      }
    } catch {
    }
  }

  if (sources.readPrivateOpeners) {
    try {
      const openers = sources.readPrivateOpeners();
      for (const entry of Object.entries(openers)) {
        pushGrouped(openersByRoom, entry[1].target.roomId, entry);
      }
    } catch {
    }
  }

  return { assistantsByRoom, cardsByRoom, pendingByRoom, openersByRoom };
}

export function createGroupAssistantSessionIdsLookup(
  sources: GroupAssistantSessionIdsSources,
): GroupAssistantSessionIdsLookup {
  let snapshot: IndexedGroupAssistantSnapshot | undefined;
  let snapshotRevision: number | undefined;

  return (roomId: string): string[] => {
    const revision = sources.getRevision?.();
    if (!snapshot || revision !== snapshotRevision) {
      snapshot = loadSnapshot(sources);
      snapshotRevision = revision;
    }
    const currentIds = new Set<string>();
    const previousIds = new Set<string>();

    for (const record of snapshot.assistantsByRoom.get(roomId) ?? []) {
      if (record.sessionId) currentIds.add(record.sessionId);
      for (const previousId of record.previousSessionIds ?? []) {
        if (previousId) previousIds.add(previousId);
      }
    }

    const addOwnedTask = (
      taskId: string | undefined,
      botId: string | undefined,
      openerTaskId: string | undefined,
      deviceId: string | null | undefined,
    ) => {
      if (!taskId) return;
      const openedByAssistant = Boolean(
        openerTaskId && (currentIds.has(openerTaskId) || previousIds.has(openerTaskId)),
      );
      const isAssistantOwned =
        (sources.assistantActorId !== null && botId === sources.assistantActorId)
        || (!(botId && sources.isLocalBot(botId)) && openedByAssistant);
      if (!isAssistantOwned) return;
      const qualified = deviceId && deviceId !== sources.selfDeviceId
        ? `${deviceId}::${taskId}`
        : taskId;
      currentIds.add(qualified);
    };

    for (const card of snapshot.cardsByRoom.get(roomId) ?? []) {
      addOwnedTask(card.taskId, card.botId, card.openerTaskId, card.deviceId);
    }

    for (const [key, card] of snapshot.pendingByRoom.get(roomId) ?? []) {
      const taskId = card.taskId ?? card.reply?.taskId ?? key;
      const botId = card.reply?.botId ?? card.target?.botId;
      const deviceId = card.deviceId ?? card.reply?.deviceId ?? null;
      addOwnedTask(taskId, botId, card.openerTaskId, deviceId);
    }

    for (const [taskId, ref] of snapshot.openersByRoom.get(roomId) ?? []) {
      addOwnedTask(taskId, ref.target.botId, ref.openerTaskId, ref.deviceId);
    }

    const currentSorted = [...currentIds].sort();
    if (currentSorted.length >= MAX_ASSISTANT_SESSION_IDS) {
      return currentSorted.slice(0, MAX_ASSISTANT_SESSION_IDS);
    }
    const remaining = MAX_ASSISTANT_SESSION_IDS - currentSorted.length;
    const historyFill = [...previousIds]
      .filter((id) => !currentIds.has(id))
      .sort()
      .slice(0, remaining);
    return [...currentSorted, ...historyFill].sort();
  };
}

export function collectGroupAssistantSessionIds(
  params: CollectGroupAssistantSessionIdsParams,
): string[] {
  return createGroupAssistantSessionIdsLookup(params)(params.roomId);
}

export function findAssistantSessionRoomId(
  records: Readonly<Record<string, ChatAssistantSessionRecord>>,
  sessionId: string,
): string | undefined {
  for (const [key, record] of Object.entries(records)) {
    if (record.sessionId === sessionId || record.previousSessionIds?.includes(sessionId)) {
      return assistantKeyRoomId(key);
    }
  }
  return undefined;
}
