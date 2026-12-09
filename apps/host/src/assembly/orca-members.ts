import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwOrcaServiceFailure } from '../../../desktop/src/main/maker-ipc/orcaServiceFailure.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostOrca } from '../agent/orca.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly memberOrca?: () => HostOrca | null; }
}

function bind(ctx: HostAssemblyContext, run: (orca: HostOrca, args: readonly unknown[], request: Parameters<HostIpcBinding>[1]) => Promise<unknown>): HostIpcBinding {
  return (args, request) => {
    const orca = ctx.memberOrca?.();
    const db = getCurrentDbClientSnapshot();
    const current = () => {
      const stamp = ctx.localDbAdmission.readOwnerStamp();
      return !!db && db.userId === request.owner.dataOwnerId && getCurrentDbClientSnapshot() === db &&
        stamp.dataOwnerId === request.owner.dataOwnerId && stamp.ownerGeneration === request.owner.ownerGeneration &&
        !ctx.localDbAdmission.isOwnerBoundaryPending() && ctx.memberOrca?.() === orca && !request.signal.aborted;
    };
    const check = () => {
      request.assertCallerAuthorized?.();
      if (!current()) throwIpcError('OWNER_CHANGED', 'Team owner changed');
    };
    check();
    if (!orca) throwIpcError('PRECONDITION_FAILED', 'Collaboration is unavailable');
    request.registerReplyCheck?.(current);
    return orca.controllerInvoke(check, () => run(orca, args, request));
  };
}
export const orcaMembersAssembly = {
  family: 'orca-members', ports: { memberOrca: 'lazy' },
  replyChannels: ['maker:mark-orca-role', 'maker:worker:project-context', 'maker:worker:switch-focus', 'maker:worker:update'],
  replyScope: ctx => captureReplyIdentity(() => ctx.memberOrca?.()),
  resultFields: {},
  bind: ctx => ({
    'maker:mark-orca-role': bind(ctx, (orca, [id, role]) => orca.markMemberRole(id, role)),
    'maker:worker:project-context': bind(ctx, (orca, [id, directory], request) => orca.projectContext(id, directory, request)),
    'maker:worker:switch-focus': bind(ctx, async (orca, [raw]) => {
      const body = raw as { leadSessionId: string; workerIdOrLabel: string };
      const result = await orca.switchFocus(body.leadSessionId, body.workerIdOrLabel);
      if (!result.ok) throwOrcaServiceFailure(result);
      return result;
    }),
    'maker:worker:update': bind(ctx, (orca, [raw]) => orca.updateMember(raw)),
  }),
} satisfies HostFamilyAssembly;
