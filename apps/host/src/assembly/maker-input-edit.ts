import { readQueueMove } from '../../../desktop/src/main/maker-ipc/inputQueueEditCore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly moveQueuedInput: (sessionId: string, clientId: string, index: number, opts: unknown, check: () => void) => Promise<unknown>;
  }
}

export const makerInputEditAssembly = {
  family: 'maker-input-edit',
  ports: { moveQueuedInput: 'lazy' },
  resultFields: {},
  replyChannels: ['maker:input:move'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  bind: ctx => ({
    'maker:input:move': ([session, client, targetIndex, opts], request) => {
      const { sessionId, clientId, index } = readQueueMove(session, client, targetIndex, opts);
      const db = getCurrentDbClientSnapshot();
      const admit = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
      const check = () => {
        admit();
        request.assertCallerAuthorized?.();
        if (!db || db.userId !== request.owner.dataOwnerId || db !== getCurrentDbClientSnapshot()) {
          throwIpcError('OWNER_CHANGED', 'Input queue owner changed');
        }
      };
      check();
      return ctx.moveQueuedInput(sessionId, clientId, index, opts, check);
    },
  }),
} satisfies HostFamilyAssembly;
