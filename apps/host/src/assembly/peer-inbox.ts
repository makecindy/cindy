import {
  servePeerInboxAction, servePeerInboxSnapshot, servePeerInboxThread,
} from '../../../desktop/src/main/peer-inbox/peerInboxActionCore.js';
import type { PeerInbox } from '../../../desktop/src/main/peer-inbox/peerInboxCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { PEER_INBOX_CHANGED_CHANNEL } from '../../../desktop/src/shared/peerInbox.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly peerInbox: () => PeerInbox | null;
  }
}

export const peerInboxFamily = {
  family: 'peer-inbox',
  ports: { peerInbox: 'lazy' },
  nativeOwnerPushChannels: [PEER_INBOX_CHANGED_CHANNEL],
  resultFields: {},
  bind: ctx => ({
    'maker:peer-inbox:act': ([request], caller) => {
      const hold = ctx.profileHoldGeneration();
      caller.signal.throwIfAborted();
      caller.assertCallerAuthorized?.();
      ctx.assertWritable();
      const owner = ctx.localDbAdmission.readOwnerStamp();
      if (ctx.localDbAdmission.isOwnerBoundaryPending() || !owner || !owner.dataOwnerId || owner.dataOwnerId !== caller.owner.dataOwnerId
        || owner.ownerGeneration !== caller.owner.ownerGeneration || ctx.profileHoldGeneration() !== hold) {
        throwIpcError('PRECONDITION_FAILED', 'Message inbox owner changed');
      }
      return servePeerInboxAction(ctx.peerInbox(), request);
    },
    'maker:peer-inbox:snapshot': () => servePeerInboxSnapshot(ctx.peerInbox()),
    'maker:peer-inbox:thread': ([request]) => servePeerInboxThread(ctx.peerInbox(), request),
  }),
} satisfies HostFamilyAssembly;
