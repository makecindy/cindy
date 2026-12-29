import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostGroupEntry } from '../agent/group-entry.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly groupMessageEditor: () => Pick<ReturnType<typeof createHostGroupEntry>, 'editMessage'> | null;
  }
}

export const groupMessageEditFamily = {
  family: 'group-message-edit',
  ports: { groupMessageEditor: 'lazy' },
  resultFields: {
    'maker:chat-server:editMessage': {
      'result|0': { ok: 'required', revision: 'required', unchanged: 'optional', rerun: 'optional' },
      'result|1': { ok: 'required', errorCode: 'required', latestText: 'optional', latestRevision: 'optional', latestDeleted: 'optional' },
    },
  },
  bind: ctx => ({
    'maker:chat-server:editMessage': ([input], caller) => {
      const hold = ctx.profileHoldGeneration();
      const check = () => {
        caller.signal.throwIfAborted();
        caller.assertCallerAuthorized?.();
        ctx.assertWritable();
        const owner = ctx.localDbAdmission.readOwnerStamp();
        if (ctx.localDbAdmission.isOwnerBoundaryPending() || !owner || !owner.dataOwnerId || owner.dataOwnerId !== caller.owner.dataOwnerId
          || owner.ownerGeneration !== caller.owner.ownerGeneration || ctx.profileHoldGeneration() !== hold) {
          throwIpcError('PRECONDITION_FAILED', 'Group edit owner changed');
        }
      };
      check();
      return ctx.groupMessageEditor()?.editMessage(input, check, caller.signal) ?? { ok: false, errorCode: 'HOST_NOT_READY' };
    },
  }),
} satisfies HostFamilyAssembly;
