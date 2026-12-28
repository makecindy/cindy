import type { SessionRowSnapshot } from '../localDb/sessionDispatchSnapshot.js';
import {
  isUncertainPeerSteerItem,
  type AgentInputQueuedMessage,
} from '../../shared/agentInputQueue.js';

export async function readVisibleSessionQueueBlock<T extends { queuedMessageId: string }>(
  current: () => T | undefined,
  row: () => Promise<Pick<SessionRowSnapshot, 'source' | 'hiddenAt' | 'status' | 'remoteHostId'> | null>,
) {
  const initial = current();
  if (!initial) return;
  const session = await row();
  if (!session?.source || session.source === 'shared' || session.hiddenAt != null || session.status !== 'active' || session.remoteHostId) return;
  const latest = current();
  return latest?.queuedMessageId === initial.queuedMessageId ? latest : undefined;
}

export function isUnrestorableLegacyBotQueueClientId(clientId: string): boolean {
  return clientId.startsWith('bot-dm:') || /^bot-delegation-(?:start|resume|unpause|interject):/.test(clientId);
}

export interface SessionQueueInspectionEntry {
  queuedMessageId: string;
  position: number;
  source: 'user' | 'orca' | 'scheduler' | 'session' | 'plugin';
  sourceLabel: string | null;
  enqueuedAtMs: number | null;
  content: string;
  consuming: boolean;
  held: boolean;
  keepQueued?: boolean;
}

export interface SessionQueueCountDeps {
  getLiveQueue: (sessionId: string) => SessionQueueInspectionEntry[] | null | undefined;
  loadPersistedCounts: (sessionIds: readonly string[]) => Promise<Record<string, number>>;
}

export async function resolveSessionQueueCounts(
  sessionIds: readonly string[],
  deps: SessionQueueCountDeps,
): Promise<Record<string, number>> {
  const uniqueIds = [...new Set(sessionIds)];
  const readLiveQueue = (
    sessionId: string,
  ): SessionQueueInspectionEntry[] | null | undefined => {
    try {
      return deps.getLiveQueue(sessionId);
    } catch {
      return undefined;
    }
  };
  const unrestoredIds = uniqueIds.filter((sessionId) => readLiveQueue(sessionId) === null);
  const persistedCounts = await deps.loadPersistedCounts(unrestoredIds);
  return Object.fromEntries(
    uniqueIds.map((sessionId) => {
      const live = readLiveQueue(sessionId);
      if (live !== null) return [sessionId, live?.length ?? 0];
      return [sessionId, persistedCounts[sessionId] ?? 0];
    }),
  );
}

export function projectSessionQueueForInspection(
  pendingQueue: readonly AgentInputQueuedMessage[],
  steeringQueueClientIds: readonly string[],
  activeItem: AgentInputQueuedMessage | null = null,
  directSteeringItems: readonly AgentInputQueuedMessage[] = [],
): SessionQueueInspectionEntry[] {
  const consumingIds = new Set(steeringQueueClientIds);
  const seen = new Set<string>();
  const result: SessionQueueInspectionEntry[] = [];
  const append = (item: AgentInputQueuedMessage, consuming: boolean): void => {
    if (seen.has(item.clientId)) return;
    seen.add(item.clientId);
    result.push({
      queuedMessageId: item.clientId,
      position: result.length,
      source: queueSource(item),
      sourceLabel: queueSourceLabel(item),
      enqueuedAtMs: acceptedAtMs(item),
      content:
        item.origin?.kind === 'orca' || item.origin?.kind === 'session'
          ? (item.origin.displayText ?? item.text)
          : item.text,
      consuming,
      held: item.held === true,
      ...(item.keepQueued ? { keepQueued: true } : {}),
    });
  };

  if (activeItem) append(activeItem, true);
  for (const item of directSteeringItems) append(item, true);
  for (const item of pendingQueue) append(item, consumingIds.has(item.clientId) || isUncertainPeerSteerItem(item));
  return result;
}

function acceptedAtMs(item: AgentInputQueuedMessage): number | null {
  if (typeof item.hostAcceptedAtMs === 'number' && Number.isFinite(item.hostAcceptedAtMs)) {
    return item.hostAcceptedAtMs;
  }
  return parseCreatedAt(item.chatMessage.createdAt);
}

function queueSource(item: AgentInputQueuedMessage): SessionQueueInspectionEntry['source'] {
  if (item.sourcePlugin) return 'plugin';
  return item.origin?.kind ?? 'user';
}

function queueSourceLabel(item: AgentInputQueuedMessage): string | null {
  if (item.sourcePlugin) return item.sourcePlugin.pluginId;
  if (item.origin?.kind === 'orca') return item.origin.senderLabel;
  if (item.origin?.kind === 'scheduler') return item.origin.scheduleName;
  if (item.origin?.kind === 'session') return item.origin.senderSessionId;
  return null;
}

function parseCreatedAt(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}
