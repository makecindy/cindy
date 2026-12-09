import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { listAtResourceProjectRoots } from '../../../desktop/src/main/maker-ipc/atResourceProjectRoots.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { createHostAtContext, type AtContextPorts } from '../ipc-bindings/maker-at-context.js';
import { AT_CONTEXT_RESULT_FIELDS } from '../ipc-bindings/maker-at-context-fields.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

type SessionPorts = Omit<AtContextPorts, 'registeredRoots'>;
declare module './family-ports.js' {
  interface HostFamilySources { readonly atContext: SessionPorts; }
}

export function assembleAtContext(ctx: HostAssemblyContext, request?: HostIpcHandlerContext, caller?: () => void) {
  const owner = request?.owner ?? ctx.localDbAdmission.readOwnerStamp();
  const admission = captureHostTaskWriteAdmission(ctx.localDbAdmission, { owner, signal: request?.signal });
  const database = getCurrentDbClientSnapshot();
  const check = () => {
    admission();
    caller?.();
    if (!database || database.userId !== owner.dataOwnerId || getCurrentDbClientSnapshot() !== database) {
      throwIpcError('PRECONDITION_FAILED', 'The account database changed');
    }
  };
  check();
  const service = createHostAtContext({
    ...ctx.atContext,
    registeredRoots: listAtResourceProjectRoots,
  });
  return {
    scan: (kind: unknown, input: unknown) => service.scan(kind, input, check),
    usage: (id: unknown, mayRestore: boolean) => service.usage(id, mayRestore, check),
  };
}

export const makerAtContextAssembly = {
  family: 'maker-at-context', ports: { atContext: 'lazy' }, resultFields: AT_CONTEXT_RESULT_FIELDS,
  bind: ctx => ({
    'maker:scan-at-resources': ([kind, input], request) => assembleAtContext(ctx, request).scan(kind, input),
    'maker:get-context-usage': ([id, options], request) => assembleAtContext(ctx, request).usage(id, options != null),
  }),
  replyChannels: ['maker:get-context-usage', 'maker:scan-at-resources'],
  replyScope: ctx => captureReplyIdentity(getCurrentDbClientSnapshot, ctx.profileHoldGeneration),
} satisfies HostFamilyAssembly;
