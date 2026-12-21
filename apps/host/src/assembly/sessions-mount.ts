import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostGoalRuntime } from '../agent/goal-runtime.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { captureSessionControlLease, type SessionControlAdmission } from '../agent/session-control-admission.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

type ProfileWriter = { readonly profile: string; assertCurrent(): void; assertDeliveryCurrent?(): void };

export function captureMountedSessionWriter(
  readAdmission: () => SessionControlAdmission | undefined,
  readWriter: () => ProfileWriter | null | undefined,
) {
  const admission = readAdmission();
  const epoch = admission?.current();
  const checkEpoch = captureSessionControlLease(admission, epoch);
  const writer = readWriter();
  if (!writer) throwIpcError('PRECONDITION_FAILED', 'Original profile writer unavailable');
  const checkIdentity = () => {
    if (readAdmission() !== admission || admission?.current() !== epoch || readWriter() !== writer ||
        writer.profile !== epoch?.profile)
      throwIpcError('PRECONDITION_FAILED', 'Original session writer changed');
  };
  const write = () => {
    checkIdentity();
    checkEpoch();
    writer.assertCurrent();
  };
  write();
  return {
    write,
    deliver() {
      checkIdentity();
      if (writer.assertDeliveryCurrent) writer.assertDeliveryCurrent();
      else write();
    },
  };
}

interface SessionMount {
  writer(): ProfileWriter | null | undefined;
  admission(): SessionControlAdmission | undefined;
  goal(owner: HostIpcOwnerStamp): ReturnType<HostGoalRuntime['controls']>;
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly sessionMount?: SessionMount }
}

type Admitted = (ports: SessionMount, args: readonly unknown[], owner: HostIpcOwnerStamp) => Promise<unknown>;

function captureGoalWriter(ctx: HostAssemblyContext, ports: SessionMount) {
  if (ports.writer() !== null) return captureMountedSessionWriter(ports.admission, ports.writer);
  const checkStandalone = () => {
    if (ports.writer() !== null || ports.admission() !== undefined || ctx.currentAdmission() !== null) {
      throwIpcError('PRECONDITION_FAILED', 'Goal profile admission changed');
    }
  };
  checkStandalone();
  return { deliver: checkStandalone };
}

function bind(ctx: HostAssemblyContext, operation: Admitted): HostIpcBinding {
  return (args, request) => {
    const ports = ctx.sessionMount;
    if (!ports || !request.callerDocument) throwIpcError('PRECONDITION_FAILED', 'Session control requires a desktop document');
    const db = getCurrentDbClientSnapshot();
    const checkOwner = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
    checkOwner();
    request.assertCallerAuthorized?.();
    const writer = captureGoalWriter(ctx, ports);
    request.registerReplyCheck?.(() => {
      request.signal.throwIfAborted();
      request.assertCallerAuthorized?.();
      writer.deliver();
      return true;
    });
    if (!db || db.userId !== request.owner.dataOwnerId || db !== getCurrentDbClientSnapshot())
      throwIpcError('OWNER_CHANGED', 'Session database changed');
    return operation(ports, args, request.owner);
  };
}

const ok = { result: { ok: 'required' } } as const;
export const sessionsMount = {
  family: 'sessions-mount',
  ports: { sessionMount: 'lazy' },
  resultFields: { 'maker:goal:clear': ok, 'maker:goal:pause': ok, 'maker:goal:resume': ok, 'maker:goal:update': ok },
  replyChannels: ['maker:goal:clear', 'maker:goal:pause', 'maker:goal:resume', 'maker:goal:update'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  bind: ctx => ({
    'maker:goal:clear': bind(ctx, (p, [id], owner) => p.goal(owner).clear(id)),
    'maker:goal:pause': bind(ctx, (p, [id], owner) => p.goal(owner).pause(id)),
    'maker:goal:resume': bind(ctx, (p, [id], owner) => p.goal(owner).resume(id)),
    'maker:goal:update': bind(ctx, (p, [input], owner) => p.goal(owner).update(input)),
  }),
} satisfies HostFamilyAssembly;
