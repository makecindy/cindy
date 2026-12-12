import { and, eq, sql } from 'drizzle-orm';
import { throwIpcError } from '../utils/ipcValidate.js';
import { sessions } from './schema.js';

export function validateInboxHandledPatch(patch: Record<string, unknown>): void {
  if (!Object.hasOwn(patch, 'inboxHandled')) return;
  const activity = patch.inboxHandled;
  if (activity && typeof activity === 'object' && Object.keys(patch).length === 1 &&
    Object.keys(activity).length === 1 && Object.hasOwn(activity, 'reopen') && 'reopen' in activity &&
    typeof activity.reopen === 'string' && Number.isFinite(Date.parse(activity.reopen))) return;
  if (Object.keys(patch).length !== 1 || (activity !== null
    && (typeof activity !== 'string' || !Number.isFinite(Date.parse(activity))))) {
    throwIpcError('INVALID_PARAMS', 'inboxHandled requires a standalone activity timestamp or null');
  }
}

export function inboxHandledWhere(sessionId: string, activity: string | null | { reopen: string }) {
  return and(
    eq(sessions.id, sessionId),
    eq(sessions.status, 'active'),
    activity && typeof activity === 'object'
      ? eq(sessions.inboxHandledAt, Date.parse(activity.reopen))
      : sql`COALESCE(${sessions.lastActivityAt}, ${sessions.userSendAt}) IS ${activity === null ? null : Date.parse(activity)}`,
  );
}
