import { readQueueMerge, readQueueMove } from '../../../desktop/src/main/maker-ipc/inputQueueEditCore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly mergeQueuedInputs: (sessionId: string, ids: string[], opts: unknown, check: () => void) => Promise<unknown>;
    readonly moveQueuedInput: (sessionId: string, clientId: string, index: number, opts: unknown, check: () => void) => Promise<unknown>;
  }
}

function queueEditAdmission(ctx: HostAssemblyContext, request: Parameters<HostIpcBinding>[1]) {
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
  return check;
}

export const makerInputEditAssembly = {
  family: 'maker-input-edit',
  ports: { moveQueuedInput: 'lazy', mergeQueuedInputs: 'lazy' },
  resultFields: {},
  replyChannels: ['maker:input:move', 'maker:input:merge'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  bind: ctx => ({
    'maker:input:merge': ([session, clientIds, opts], request) => {
      const parsed = readQueueMerge(session, clientIds);
      return ctx.mergeQueuedInputs(parsed.sessionId, parsed.clientIds, opts, queueEditAdmission(ctx, request));
    },
    'maker:input:move': ([session, client, targetIndex, opts], request) => {
      const { sessionId, clientId, index } = readQueueMove(session, client, targetIndex);
      const check = queueEditAdmission(ctx, request);
      return ctx.moveQueuedInput(sessionId, clientId, index, opts, check);
    },
  }),
} satisfies HostFamilyAssembly;
