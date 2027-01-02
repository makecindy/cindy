import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { parseOrcaRemoteLead } from './orcaRemoteWorker.js';
import { parseSessionCreatedBy } from './sessionOrigin.js';

export const MAX_CACHED_DEVICES = 8;
export const MAX_CACHED_SESSIONS_PER_DEVICE = 100;
export const MAX_SESSION_LIST_BYTES = 512 * 1024;
export const SESSION_LIST_SHRINK_STEPS = [MAX_CACHED_SESSIONS_PER_DEVICE, 40, 15] as const;
export const MAX_CACHED_TEXT_CHARS = 240;

const MAX_COERCED_JSON_STRING_CHARS = 8 * 1024;
const COERCE_JSON_PARSE_WORK_MULTIPLIER = 2;
const COERCE_MIN_JSON_PARSE_WORK_UNITS = 1024;
const COERCE_NAME_SANITIZE_WORK_MULTIPLIER = 4;

export interface CoerceSessionWorkBudget {
  consume(units: number): boolean;
}

function isBoundedOptionalString(value: unknown): boolean {
  return typeof value !== 'string' || value.length <= MAX_COERCED_JSON_STRING_CHARS;
}

const SESSION_FIELD_WHITELIST = [
  'id',
  'userId',
  'title',
  'workingDir',
  'projectDir',
  'remoteHostId',
  'workspaceKind',
  'worktreePath',
  'model',
  'effort',
  'permissionMode',
  'fastMode',
  'status',
  'agentKind',
  'providerId',
  'agentDeviceId',
  'source',
  'orcaRole',
  'parentSessionId',
  'pinnedAt',
  'snoozedUntil',
  'snoozedAt',
  'archivedAt',
  'inboxHandledAt',
  'lastTurnInboxPolicy',
  'lastUserMessageOrigin',
  'imInboxBound',
  'preview',
  'userSendAt',
  'lastActivityAt',
  'createdAt',
  'updatedAt',
] as const;

const TRUNCATED_TEXT_FIELDS = new Set<string>([
  'title',
  'preview',
  'workingDir',
  'worktreePath',
  'model',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseActivityTime(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function truncateCachedText(value: string): string {
  return value.length > MAX_CACHED_TEXT_CHARS ? value.slice(0, MAX_CACHED_TEXT_CHARS) : value;
}

export function sessionListActivityTime(
  session:
    | {
        lastActivityAt?: unknown;
        userSendAt?: unknown;
        updatedAt?: unknown;
        createdAt?: unknown;
      }
    | undefined,
): number {
  if (!session) return 0;
  return (
    parseActivityTime(
      getSessionListActivityAt({
        lastActivityAt: session.lastActivityAt,
        userSendAt: session.userSendAt,
        updatedAt: session.updatedAt,
      }),
    ) || parseActivityTime(session.createdAt)
  );
}

export function coerceCachedSession(
  input: unknown,
  workBudget?: CoerceSessionWorkBudget,
): Record<string, unknown> | null {
  if (!isRecord(input)) return null;
  if (typeof input.id !== 'string' || !input.id) return null;
  const status = input.status;
  if (status !== 'active' && status !== 'archived') return null;
  const out: Record<string, unknown> = {};
  for (const key of SESSION_FIELD_WHITELIST) {
    const value = input[key];
    if (value === undefined) continue;
    const identityPath = key === 'workingDir' && input.projectDir == null;
    out[key] =
      typeof value === 'string' && !identityPath && TRUNCATED_TEXT_FIELDS.has(key)
        ? truncateCachedText(value)
        : value;
  }
  const imChannel = input.imChannel;
  if (imChannel === null || (typeof imChannel === 'string' && imChannel.length <= MAX_CACHED_TEXT_CHARS)) {
    out.imChannel = imChannel;
  }
  const companion = input.companion;
  if (isRecord(companion) && typeof companion.id === 'string' && typeof companion.role === 'string') {
    out.companion = {
      id: companion.id,
      role: companion.role,
      ...(typeof companion.taskProjectDir === 'string'
        ? { taskProjectDir: companion.taskProjectDir }
        : {}),
      ...(typeof companion.channel === 'string' ? { channel: companion.channel } : {}),
      ...(typeof companion.routineId === 'string' ? { routineId: companion.routineId } : {}),
    };
  }
  const rawLead = input.orcaRemoteLead;
  if (typeof rawLead === 'string') {
    if (rawLead.length <= MAX_COERCED_JSON_STRING_CHARS) {
      const workUnits = Math.max(
        rawLead.length * COERCE_JSON_PARSE_WORK_MULTIPLIER,
        COERCE_MIN_JSON_PARSE_WORK_UNITS,
      );
      if (workBudget && !workBudget.consume(workUnits)) return null;
      const orcaRemoteLead = parseOrcaRemoteLead(rawLead);
      if (orcaRemoteLead) out.orcaRemoteLead = orcaRemoteLead;
    }
  } else if (isRecord(rawLead)) {
    const orcaRemoteLead = parseOrcaRemoteLead(rawLead);
    if (orcaRemoteLead) out.orcaRemoteLead = orcaRemoteLead;
  }
  const rawCreatedBy = input.createdBySession;
  if (typeof rawCreatedBy === 'string') {
    if (rawCreatedBy.length <= MAX_COERCED_JSON_STRING_CHARS) {
      const workUnits = Math.max(
        rawCreatedBy.length * COERCE_NAME_SANITIZE_WORK_MULTIPLIER,
        COERCE_MIN_JSON_PARSE_WORK_UNITS,
      );
      if (workBudget && !workBudget.consume(workUnits)) return null;
      const createdBySession = parseSessionCreatedBy(rawCreatedBy);
      if (createdBySession) out.createdBySession = createdBySession;
    }
  } else if (isRecord(rawCreatedBy)) {
    const kind = rawCreatedBy.kind;
    const sessionId = rawCreatedBy.sessionId;
    if (kind === 'session' && typeof sessionId === 'string') {
      const title = rawCreatedBy.title;
      const deviceId = rawCreatedBy.deviceId;
      const deviceName = rawCreatedBy.deviceName;
      const botId = rawCreatedBy.botId;
      const botName = rawCreatedBy.botName;
      const groupId = rawCreatedBy.groupId;
      const groupName = rawCreatedBy.groupName;
      const messageClientId = rawCreatedBy.messageClientId;
      if (
        sessionId.length <= MAX_COERCED_JSON_STRING_CHARS
        && isBoundedOptionalString(title)
        && isBoundedOptionalString(deviceId)
        && isBoundedOptionalString(deviceName)
        && isBoundedOptionalString(botId)
        && isBoundedOptionalString(botName)
        && isBoundedOptionalString(groupId)
        && isBoundedOptionalString(groupName)
        && isBoundedOptionalString(messageClientId)
      ) {
        const idChars =
          sessionId.length
          + (typeof deviceId === 'string' ? deviceId.length : 0)
          + (typeof botId === 'string' ? botId.length : 0)
          + (typeof groupId === 'string' ? groupId.length : 0)
          + (typeof messageClientId === 'string' ? messageClientId.length : 0);
        const nameChars =
          (typeof title === 'string' ? title.length : 0)
          + (typeof deviceName === 'string' ? deviceName.length : 0)
          + (typeof botName === 'string' ? botName.length : 0)
          + (typeof groupName === 'string' ? groupName.length : 0);
        const workUnits = idChars + nameChars * COERCE_NAME_SANITIZE_WORK_MULTIPLIER;
        if (workBudget && workUnits > 0 && !workBudget.consume(workUnits)) return null;
        const createdBySession = parseSessionCreatedBy({
          kind,
          sessionId,
          title,
          deviceId,
          deviceName,
          botId,
          botName,
          groupId,
          groupName,
          messageClientId,
        });
        if (createdBySession) out.createdBySession = createdBySession;
      }
    }
  }
  return out;
}
