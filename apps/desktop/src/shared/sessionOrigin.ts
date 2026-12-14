import { sanitizeSourceMessageClientId, sanitizeSourceName, type MessageSourceGroup } from '@cindy/maker-shared/message-source';

export interface SessionCreatedBy {
  kind: 'session';
  sessionId: string;
  title?: string;
  deviceId?: string;
  deviceName?: string;
  botId?: string;
  botName?: string;
  groupId?: string;
  groupName?: string;
  messageClientId?: string;
}

const MAX_ID = 512;
const MAX_DEVICE_ID = 128;

function boundedId(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

export function resolveDispatchGroupOrigin(
  botId: string | undefined,
  activeGroup: MessageSourceGroup | undefined,
  inherited: SessionCreatedBy | null,
): Pick<SessionCreatedBy, 'groupId' | 'groupName'> {
  const groupId = botId ? undefined : activeGroup?.groupId ?? inherited?.groupId;
  const groupName = activeGroup ? sanitizeSourceName(activeGroup.name) : groupId ? inherited?.groupName : undefined;
  return {
    ...(groupId ? { groupId } : {}),
    ...(groupName ? { groupName } : {}),
  };
}

export function buildSessionCreatedBy(input: {
  sessionId: string;
  title?: unknown;
  deviceId?: unknown;
  deviceName?: unknown;
  botId?: unknown;
  botName?: unknown;
  groupId?: unknown;
  groupName?: unknown;
  messageClientId?: unknown;
}): SessionCreatedBy | null {
  const sessionId = boundedId(input.sessionId, MAX_ID);
  if (!sessionId) return null;
  const title = sanitizeSourceName(input.title);
  const deviceId = boundedId(input.deviceId, MAX_DEVICE_ID);
  const deviceName = deviceId ? sanitizeSourceName(input.deviceName) : undefined;
  const botId = boundedId(input.botId, MAX_DEVICE_ID);
  const botName = botId ? sanitizeSourceName(input.botName) : undefined;
  const groupId = botId ? null : boundedId(input.groupId, MAX_DEVICE_ID);
  const groupName = groupId || botId ? sanitizeSourceName(input.groupName) : undefined;
  const messageClientId = sanitizeSourceMessageClientId(input.messageClientId);
  return {
    kind: 'session',
    sessionId,
    ...(title ? { title } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(deviceName ? { deviceName } : {}),
    ...(botId ? { botId } : {}),
    ...(botName ? { botName } : {}),
    ...(groupId ? { groupId } : {}),
    ...(groupName ? { groupName } : {}),
    ...(messageClientId ? { messageClientId } : {}),
  };
}

export function parseSessionCreatedBy(raw: unknown): SessionCreatedBy | null {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.kind !== 'session') return null;
  if (typeof record.sessionId !== 'string') return null;
  return buildSessionCreatedBy({
    sessionId: record.sessionId,
    title: record.title,
    deviceId: record.deviceId,
    deviceName: record.deviceName,
    botId: record.botId,
    botName: record.botName,
    groupId: record.groupId,
    groupName: record.groupName,
    messageClientId: record.messageClientId,
  });
}

export function serializeSessionCreatedBy(origin: SessionCreatedBy): string {
  return JSON.stringify(origin);
}
