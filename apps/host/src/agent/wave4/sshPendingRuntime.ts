import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { wireRemoteSsh } from '../../assembly/wiring/remote-ssh.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { closedSshManagementBindings } from '../../ipc-bindings/remote-ssh-management.js';
import type { SessionRequestScope } from './helpAskRuntime.js';

const dismiss = 'maker:remote-ssh:cc-mgr-dismiss-pending-upgrade';

export function createSshPendingRuntime(ports: ReturnType<typeof wireRemoteSsh>) {
  return (operation: string, ctx: HostIpcHandlerContext, scope: SessionRequestScope) => {
    if (operation !== dismiss) return null;
    const native = ctx.nativeHostInstance;
    const runtime = ports.remoteSsh.getSshRuntime();
    if (!runtime) throwIpcError('PRECONDITION_FAILED', 'SSH management unavailable');
    const registration = scope.registration;
    const signal = AbortSignal.any([ctx.signal, scope.signal, registration.signal]);
    const verify = () => {
      signal.throwIfAborted();
      if (getDeviceLinkInvokeContext() || ctx.caller !== 'local' || !native || native !== ctx.nativeHostInstance || !ctx.callerDocument ||
          registration.document !== ctx.callerDocument || registration.owner.dataOwnerId !== ctx.owner.dataOwnerId ||
          registration.owner.ownerGeneration !== ctx.owner.ownerGeneration || !ctx.assertCallerAuthorized || !ctx.registerReplyCheck)
        throwIpcError('PERMISSION_DENIED', 'SSH management requires the original local document');
      ctx.assertCallerAuthorized();
      scope.assertCurrent();
      if (ports.remoteSsh.getSshRuntime() !== runtime) throwIpcError('OWNER_CHANGED', 'SSH runtime changed');
      runtime.pool.assertReplyIdentity();
    };
    verify();
    const initial = runtime.management;
    let used = false;
    return async (payload: unknown) => {
      if (used) throwIpcError('PRECONDITION_FAILED', 'Dismissal already attempted');
      used = true;
      verify();
      scope.assertBeforeCommit();
      const checks: Array<() => boolean> = [];
      let committed = false;
      const endpoint = ports.sshManagement({
        ...ctx, signal,
        assertCallerAuthorized() {
          verify();
          if (!committed) scope.assertBeforeCommit();
        },
        registerReplyCheck(check) {
          checks.push(check);
          ctx.registerReplyCheck!(check);
        },
      });
      const api = runtime.management;
      if (!api || endpoint.runtime !== runtime || (initial && initial !== api))
        throwIpcError('OWNER_CHANGED', 'SSH management changed');
      const handler = closedSshManagementBindings({ getSshRuntime: () => runtime })[dismiss];
      const result = await handler([payload], endpoint.request);
      committed = true;
      verify();
      if (api !== runtime.management || !checks.length || !checks.every(check => check()))
        throwIpcError('PRECONDITION_FAILED', 'SSH dismissal receipt retired');
      return result;
    };
  };
}
