import type {
  ChatAssistantSessionRecord,
  ChatLiveTaskCardRecord,
  ChatPendingTaskCardRecord,
  ChatPrivateTaskReturnRecord,
} from './chatServerWorkspaces.js';

export interface CollectGroupAssistantSessionIdsParams {
  roomId: string;
  assistantActorId: string | null;
  selfDeviceId: string | null;
  isLocalBot: (botId: string) => boolean;
  readAssistantSessions: () => Record<string, ChatAssistantSessionRecord>;
  readTaskCards: () => Record<string, ChatLiveTaskCardRecord>;
  readPendingCards?: () => Record<string, ChatPendingTaskCardRecord>;
  readPrivateOpeners?: () => Record<string, ChatPrivateTaskReturnRecord>;
}

const MAX_ASSISTANT_SESSION_IDS = 200;

export function collectGroupAssistantSessionIds(
  params: CollectGroupAssistantSessionIdsParams,
): string[] {
  const {
    roomId,
    assistantActorId,
    selfDeviceId,
    isLocalBot,
    readAssistantSessions,
    readTaskCards,
    readPendingCards,
    readPrivateOpeners,
  } = params;
  const ids = new Set<string>();
  const threadPrefix = `${roomId}:thread:`;

  try {
    const assistants = readAssistantSessions();
    for (const [key, record] of Object.entries(assistants)) {
      if (key !== roomId && !key.startsWith(threadPrefix)) continue;
      if (record.sessionId) ids.add(record.sessionId);
      for (const previousId of record.previousSessionIds ?? []) {
        if (previousId) ids.add(previousId);
      }
    }
  } catch {
  }

  const addOwnedTask = (
    taskId: string | undefined,
    botId: string | undefined,
    openerTaskId: string | undefined,
    deviceId: string | null | undefined,
  ) => {
    if (!taskId) return;
    const isAssistantOwned =
      (assistantActorId !== null && botId === assistantActorId)
      || (!(botId && isLocalBot(botId)) && Boolean(openerTaskId && ids.has(openerTaskId)));
    if (!isAssistantOwned) return;
    const qualified = deviceId && deviceId !== selfDeviceId
      ? `${deviceId}::${taskId}`
      : taskId;
    ids.add(qualified);
  };

  try {
    const cards = readTaskCards();
    for (const card of Object.values(cards)) {
      if (card.roomId !== roomId) continue;
      addOwnedTask(card.taskId, card.botId, card.openerTaskId, card.deviceId);
    }
  } catch {
  }

  if (readPendingCards) {
    try {
      const pending = readPendingCards();
      for (const [key, card] of Object.entries(pending)) {
        const cardRoomId = card.reply?.roomId ?? card.target?.roomId;
        if (cardRoomId !== roomId) continue;
        const taskId = card.taskId ?? card.reply?.taskId ?? key;
        const botId = card.reply?.botId ?? card.target?.botId;
        const deviceId = card.deviceId ?? card.reply?.deviceId ?? null;
        addOwnedTask(taskId, botId, card.openerTaskId, deviceId);
      }
    } catch {
    }
  }

  if (readPrivateOpeners) {
    try {
      const openers = readPrivateOpeners();
      for (const [taskId, ref] of Object.entries(openers)) {
        if (ref.target.roomId !== roomId) continue;
        addOwnedTask(taskId, ref.target.botId, ref.openerTaskId, ref.deviceId);
      }
    } catch {
    }
  }

  return [...ids].sort().slice(0, MAX_ASSISTANT_SESSION_IDS);
}

export function findAssistantSessionRoomId(
  records: Readonly<Record<string, ChatAssistantSessionRecord>>,
  sessionId: string,
): string | undefined {
  for (const [key, record] of Object.entries(records)) {
    if (record.sessionId === sessionId || record.previousSessionIds?.includes(sessionId)) {
      return key.split(':thread:')[0] ?? '';
    }
  }
  return undefined;
}
