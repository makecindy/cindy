import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { listAtResourceProjectRoots } from '../../../desktop/src/main/maker-ipc/atResourceProjectRoots.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { findAtResourceWorktree } from '../../../desktop/src/main/worktree/atResourceWorktreeCore.js';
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
  const checkDatabase = () => {
    if (!database || database.userId !== owner.dataOwnerId || getCurrentDbClientSnapshot() !== database) {
      throwIpcError('PRECONDITION_FAILED', 'The account database changed');
    }
  };
  const check = () => {
    admission();
    caller?.();
    checkDatabase();
  };
  check();
  const sessions = ctx.atContext;
  const service = createHostAtContext({ ...sessions, registeredRoots: listAtResourceProjectRoots });
  return {
    async scan(kind: unknown, input: unknown) {
      const ownerId = owner.dataOwnerId;
      if ((!request && !caller) || !ownerId) return service.scan(kind, input, check);
      const checkReply = request
        ? () => {
            request.signal.throwIfAborted();
            request.assertCallerAuthorized?.();
            if (ctx.localDbAdmission.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp())) {
              throwIpcError('OWNER_CHANGED', 'Active account changed');
            }
            checkDatabase();
          }
        : check;
      const findWorktree = (dir: string, guard: () => void) => findAtResourceWorktree(ctx.profileDir, dir, ownerId,
        id => sessions.readSession(id, { allowInactive: true }), guard);
      const worktreeService = createHostAtContext({ ...sessions, async registeredRoots(dir, guard) {
        const projects = await listAtResourceProjectRoots(dir, guard);
        if (projects.length) return projects;
        const grant = await findWorktree(dir, guard);
        return grant ? [{ ...grant.root, managedWorktree: true, prepareReply: () => grant.prepareReply(checkReply) }] : [];
      } });
      return worktreeService.scan(kind, input, check,
        request?.checkBeforeReply && { check: checkReply, register: request.checkBeforeReply });
    },
    usage: (id: unknown, mayRestore: boolean) => service.usage(id, mayRestore, check),
  };
}

export const makerAtContextAssembly = {
  family: 'maker-at-context', ports: { atContext: 'lazy' }, resultFields: AT_CONTEXT_RESULT_FIELDS,
  bind: ctx => ({
    'maker:scan-at-resources': ([kind, input], request) => assembleAtContext(ctx, request).scan(kind, input),
    'maker:get-context-usage': async ([id, options], request) => {
      const result = await assembleAtContext(ctx, request).usage(id, options != null);
      const { textEstimate, apiUsage, ...base } = result;
      const { cacheUsageUnavailable: _cacheUsageUnavailable, ...legacyApiUsage } = apiUsage ?? {};
      return {
        ...base,
        ...(textEstimate && { textEstimate: { method: textEstimate.method, items: textEstimate.items } }),
        apiUsage: apiUsage ? legacyApiUsage : null,
      };
    },
    'maker:get-context-usage:v2': ([id, options], request) => assembleAtContext(ctx, request).usage(id, options != null),
  }),
  replyChannels: ['maker:get-context-usage', 'maker:get-context-usage:v2', 'maker:scan-at-resources'],
  replyScope: ctx => captureReplyIdentity(getCurrentDbClientSnapshot, ctx.profileHoldGeneration),
} satisfies HostFamilyAssembly;
