import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getTeamByLeadSession, getTeamByWorkerSession } from '../../../desktop/src/main/localDb/orcaTeamStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { workerIndexFor } from '../agent/orcaWorkerIndex.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

function admit(ctx: HostAssemblyContext, request: HostIpcHandlerContext) {
  const db = getCurrentDbClientSnapshot();
  const { dataOwnerId, ownerGeneration } = request.owner;
  const current = () => {
    const stamp = ctx.localDbAdmission.readOwnerStamp();
    return !!db && db.userId === dataOwnerId && getCurrentDbClientSnapshot() === db
      && stamp.dataOwnerId === dataOwnerId && stamp.ownerGeneration === ownerGeneration
      && !ctx.localDbAdmission.isOwnerBoundaryPending();
  };
  if (!db || !current()) throwIpcError('OWNER_CHANGED', 'Orca member database changed');
  request.registerReplyCheck?.(current);
  return workerIndexFor(db, ownerGeneration);
}

export const orcaWorkerIndexAssembly = {
  family: 'orca-worker-index',
  replyChannels: ['local-db:orca-workflows:get-by-lead', 'local-db:orca-workflows:get-by-worker-session',
    'local-db:orca-workflows:list-workers-by-lead', 'local-db:orca-workflows:list-workers-by-leads'],
  resultFields: {},
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  bind: ctx => ({
    'local-db:orca-workflows:get-by-lead': ([id], request) => {
      admit(ctx, request);
      return getTeamByLeadSession(id as string);
    },
    'local-db:orca-workflows:get-by-worker-session': ([id], request) => {
      admit(ctx, request);
      return getTeamByWorkerSession(id as string);
    },
    'local-db:orca-workflows:list-workers-by-lead': ([id], request) =>
      admit(ctx, request).listWorkersByLeadSingleFlight(id as string),
    'local-db:orca-workflows:list-workers-by-leads': ([ids], request) =>
      admit(ctx, request).listWorkersByLeadsSingleFlight(ids as string[]),
  }),
} satisfies HostFamilyAssembly;
