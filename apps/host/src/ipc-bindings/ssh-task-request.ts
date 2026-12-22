import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';

const OWNER_CHANGED = { status: 409, body: { error: 'owner_scope_changed' } };

export function captureSshTaskRequest(
  readOwner: () => HostIpcOwnerStamp | null | undefined,
  disconnected: () => boolean,
) {
  const owner = readOwner();
  const sameOwner = () => {
    const current = readOwner();
    return !!owner?.dataOwnerId && current?.dataOwnerId === owner.dataOwnerId
      && current.ownerGeneration === owner.ownerGeneration;
  };
  const assertCurrent = () => {
    if (!sameOwner()) throw createIpcError('OWNER_CHANGED', 'Active account changed');
    if (disconnected()) throw createIpcError('CONNECTION_CANCELLED', 'Window disconnected');
  };
  return async (status: number, run: (check: () => void) => Promise<unknown>) => {
    let reply;
    try {
      assertCurrent();
      reply = { status, body: await run(assertCurrent) };
    } catch (error) {
      if (!sameOwner()) return OWNER_CHANGED;
      throw error;
    }
    return { ...reply, finalizeReply: () => sameOwner() ? reply : OWNER_CHANGED };
  };
}
