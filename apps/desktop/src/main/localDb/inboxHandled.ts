import { and, eq, sql } from 'drizzle-orm';
import { throwIpcError } from '../utils/ipcValidate.js';
import { sessions } from './schema.js';

export function validateInboxHandledPatch(patch: Record<string, unknown>): void {
  if (!Object.hasOwn(patch, 'inboxHandled')) return;
  const activity = patch.inboxHandled;
  if (Object.keys(patch).length !== 1 || (activity !== null
    && (typeof activity !== 'string' || !Number.isFinite(Date.parse(activity))))) {
    throwIpcError('INVALID_PARAMS', 'inboxHandled requires a standalone activity timestamp or null');
  }
}

export function inboxHandledWhere(sessionId: string, activity: string | null) {
  return and(
    eq(sessions.id, sessionId),
    eq(sessions.status, 'active'),
    sql`COALESCE(${sessions.lastActivityAt}, ${sessions.userSendAt}) IS ${activity === null ? null : Date.parse(activity)}`,
  );
}
