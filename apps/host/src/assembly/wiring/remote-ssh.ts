import { AsyncLocalStorage } from 'node:async_hooks';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../../agent/provisional-session-commit.js';
import { captureSessionControlLease } from '../../agent/session-control-admission.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { HostAssemblySources } from '../context.js';
import { captureDomainAdmission } from '../domain-admission.js';
import type { SharedWiringServices } from './services.js';

export type MountAdmissionServices = Pick<SharedWiringServices,
  'admission' | 'sessionControlAdmission' | 'taskWriteAdmission' | 'profileDir'>;
export type RemoteSshServices = MountAdmissionServices & Pick<SharedWiringServices, 'hostSsh' | 'ownerBoundary'>;

export function captureMountCaller(ports: MountAdmissionServices, ctx: HostIpcHandlerContext) {
  if (ctx.caller !== 'local' || !ctx.callerDocument)
    throwIpcError('PERMISSION_DENIED', 'A native application document is required');
  const lease = ports.admission;
  const session = ports.sessionControlAdmission;
  if (!ctx.owner.dataOwnerId || !lease || lease.profile !== session?.profile)
    throwIpcError('PRECONDITION_FAILED', 'The profile writer is unavailable');
  const root = captureDomainAdmission(ports.profileDir, lease);
  const issued = session.current();
  const owner = captureSessionControlLease(session, issued);
  const writable = captureHostTaskWriteAdmission(ports.taskWriteAdmission, ctx);
  const assertCaller = () => {
    ctx.signal.throwIfAborted();
    ctx.assertCallerAuthorized?.();
    if (lease !== ports.admission || session !== ports.sessionControlAdmission || session.current() !== issued)
      throwIpcError('PRECONDITION_FAILED', 'The profile writer changed');
  };
  const assertCurrent = () => {
    assertCaller();
    root();
    owner();
    writable();
  };
  assertCurrent();
  const assertDelivery = () => {
    if (!('assertDeliveryCurrent' in lease) || typeof lease.assertDeliveryCurrent !== 'function') return assertCurrent();
    assertCaller();
    lease.assertDeliveryCurrent();
    assertHostTaskOwner(ports.taskWriteAdmission, ctx.owner);
  };
  return { assertCurrent, assertDelivery, issued };
}

const replyScope = new AsyncLocalStorage<ReturnType<typeof captureMountCaller>>();

export function ensureHostSshManagement(
  ports: Pick<RemoteSshServices, 'hostSsh' | 'ownerBoundary' | 'sessionControlAdmission'>,
  assertCaller?: () => void,
) {
  const runtime = ports.hostSsh;
  if (!runtime) throwIpcError('PRECONDITION_FAILED', 'SSH runtime is unavailable');
  if (!runtime.management) {
    const lease = ports.sessionControlAdmission?.current();
    if (!lease) throwIpcError('PRECONDITION_FAILED', 'SSH writer retired');
    const retired = new AbortController();
    const unsubscribe = ports.ownerBoundary.onStop(() => retired.abort());
    retired.signal.addEventListener('abort', unsubscribe, { once: true });
    const startupCaller = new AsyncLocalStorage<() => void>();
    const scopedLease = { profile: lease.profile, assertCurrent() {
      const reply = replyScope.getStore();
      if (reply?.issued === lease) return reply.assertDelivery();
      lease.assertCurrent();
      startupCaller.getStore()?.();
    } };
    try {
      const take = () => runtime.takeOwnership(scopedLease, retired.signal);
      if (assertCaller) startupCaller.run(assertCaller, take);
      else take();
    } catch (error) {
      retired.abort();
      throw error;
    }
  }
  return runtime.management!;
}

export function wireRemoteSsh(ports: RemoteSshServices) {
  return {
    remoteSsh: { getSshRuntime: () => ports.hostSsh },
    sshManagement(ctx: HostIpcHandlerContext) {
      const caller = captureMountCaller(ports, ctx);
      const runtime = ports.hostSsh;
      if (!runtime) throwIpcError('PRECONDITION_FAILED', 'SSH runtime is unavailable');
      ensureHostSshManagement(ports, caller.assertCurrent);
      const request: HostIpcHandlerContext = {
        ...ctx,
        assertCallerAuthorized() {
          if (replyScope.getStore() === caller) caller.assertDelivery();
          else caller.assertCurrent();
          if (runtime !== ports.hostSsh) throwIpcError('OWNER_CHANGED', 'SSH runtime changed');
        },
        registerReplyCheck(check) {
          ctx.registerReplyCheck?.(() => replyScope.run(caller, check));
        },
      };
      return { runtime, request };
    },
  } satisfies Partial<HostAssemblySources>;
}
