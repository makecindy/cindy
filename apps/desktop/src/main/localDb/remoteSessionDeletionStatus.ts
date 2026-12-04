import { and, eq } from 'drizzle-orm';
import { isScopedPeer, parseSessionDeletionStatusRequest, SESSION_DELETE_STATUS_CHANNEL, type SessionDeletionStatus } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getDbClient } from './client/current.js';
import { sessions } from './schema.js';

/** The remote dispatcher enforces same-account access. This read matches only the exact ID and deleted status. */
export async function readRemoteSessionDeletionStatus(args: unknown[]): Promise<SessionDeletionStatus | null> {
  const source = getDeviceLinkInvokeContext();
  if (!source || source.channel !== SESSION_DELETE_STATUS_CHANNEL || source.sharedTask || isScopedPeer(source.controllerDeviceId))
    throwIpcError('PERMISSION_DENIED', 'An authorized same-account device link is required');
  const id = parseSessionDeletionStatusRequest(args);
  if (id === undefined)
    throwIpcError('INVALID_PARAMS', 'A task ID is required');

  const [row] = await getDbClient().drizzle.select({ id: sessions.id })
    .from(sessions).where(and(eq(sessions.id, id), eq(sessions.status, 'deleted'))).limit(1);
  return row ? { id: row.id, status: 'deleted' } : null;
}
