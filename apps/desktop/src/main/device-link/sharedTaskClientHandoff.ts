import type { DeviceLinkOwnershipArbiter } from './ownership.js';
import { createSharedTaskHandoffCore, createSharedTaskRetirementCore, type ReversibleWriter, type SharedTaskDrainPorts } from './sharedTaskRetirementCore.js';

export type { SharedTaskClientIdentity } from './sharedTaskRetirementCore.js';

export function createSharedTaskClientHandoff(ports: SharedTaskDrainPorts & ReversibleWriter) {
  return createSharedTaskHandoffCore(ports, {
    holdsWriter: () => ports.holdsWriter(), releaseWriter: check => ports.releaseWriter(check), resume: check => ports.resume(check),
  });
}

export type SharedTaskClientHandoff = ReturnType<typeof createSharedTaskClientHandoff>;

export function createSharedTaskRetirement(arbiter: DeviceLinkOwnershipArbiter, ports: SharedTaskDrainPorts) {
  return createSharedTaskRetirementCore(ports, arbiter.captureForRetirement());
}
