import type { HostMaintenanceBridge } from '../agent/wave4/hostMaintenanceBootstrapCore.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { SharedWiringServices } from './wiring/services.js';

export type MaintenanceReplyCommitPorts = Pick<SharedWiringServices, 'hostWriteRefusal' | 'taskWriteAdmission'> & {
  readonly maintenanceBridge?: HostMaintenanceBridge;
};

export function armMaintenanceReplyCommit(
  ports: MaintenanceReplyCommitPorts,
  request: HostIpcHandlerContext,
  attemptId: symbol,
  shouldCommit: () => boolean,
): void {
  const bridge = ports.maintenanceBridge;
  if (!bridge) return;
  const ownerAtArm = ports.taskWriteAdmission.readOwnerStamp();
  request.onReplyFinished?.((reply?: { readonly delivered?: boolean }) => {
    if (!bridge.hasPendingCommit(attemptId)) return;
    const liveOwner = ports.taskWriteAdmission.readOwnerStamp();
    const sameOwner =
      Boolean(ownerAtArm.dataOwnerId) &&
      liveOwner.dataOwnerId === ownerAtArm.dataOwnerId &&
      liveOwner.ownerGeneration === ownerAtArm.ownerGeneration;
    if (
      reply?.delivered === true &&
      shouldCommit() &&
      sameOwner &&
      !request.signal.aborted &&
      !ports.hostWriteRefusal() &&
      !ports.taskWriteAdmission.isOwnerBoundaryPending()
    ) {
      bridge.flushPendingCommit(attemptId);
    } else {
      bridge.cancelPendingCommit(attemptId);
    }
  });
}
