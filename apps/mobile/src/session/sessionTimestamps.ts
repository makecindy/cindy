import type { RemoteSession } from './types';

const NULLABLE_TIME_FIELDS = [
  'userSendAt',
  'lastActivityAt',
  'clearedAt',
  'pinnedAt',
  'snoozedUntil',
  'snoozedAt',
  'archivedAt',
  'inboxHandledAt',
] as const satisfies readonly (keyof RemoteSession)[];

export function toIsoTimestamp(value: unknown): string | null {
  if (typeof value === 'string') return value || null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function withIsoSessionTimes(
  session: RemoteSession,
  fallback: Pick<RemoteSession, 'userSendAt' | 'createdAt' | 'updatedAt'>,
): RemoteSession {
  const next: RemoteSession = {
    ...session,
    userSendAt: session.userSendAt === undefined ? fallback.userSendAt : session.userSendAt,
    createdAt: toIsoTimestamp(session.createdAt) ?? fallback.createdAt,
    updatedAt: toIsoTimestamp(session.updatedAt) ?? fallback.updatedAt,
  };
  for (const field of NULLABLE_TIME_FIELDS) {
    if (next[field] !== undefined) next[field] = toIsoTimestamp(next[field]);
  }
  return next;
}
