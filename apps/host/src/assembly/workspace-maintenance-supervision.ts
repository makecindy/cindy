import type { KeyObject } from 'node:crypto';
import {
  isWorkspaceMaintenanceOwnerCurrent,
  resolveSupervisedNativeWindowKey,
} from '../agent/wave4/workspaceMaintenanceSupervisionCore.js';
import { assembleHostMaintenanceRuntime, bootHostMaintenanceRuntime } from './host-maintenance-runtime.js';
import { assembleHostMaintenanceDrain, type HostMaintenanceDrainAssemblyPorts } from './maintenance-drain.js';

type RuntimePorts = Parameters<typeof assembleHostMaintenanceRuntime>[0];

export interface WorkspaceMaintenanceSupervisionPorts {
  readonly bootstrap: RuntimePorts['bootstrap'];
  readonly profileDir: string;
  readonly readOwnerStamp: RuntimePorts['readOwnerStamp'];
  readonly isAuthClosed: () => boolean;
  readonly stopThisInstance: () => void;
}

export const bootWorkspaceMaintenanceSupervision = bootHostMaintenanceRuntime;

export function assembleWorkspaceMaintenanceSupervision(
  ports: HostMaintenanceDrainAssemblyPorts & { readonly supervision: WorkspaceMaintenanceSupervisionPorts },
) {
  const { supervision: supervisionPorts, ...drainPorts } = ports;
  const { isAuthClosed, ...runtimePorts } = supervisionPorts;
  const assembled = assembleHostMaintenanceDrain(drainPorts);
  const runtime = assembleHostMaintenanceRuntime({
    ...runtimePorts,
    drain: assembled.maintenance,
    isCurrentOwner: () => isWorkspaceMaintenanceOwnerCurrent(drainPorts.readScope, isAuthClosed),
  });
  const lifecycle = {
    ...assembled.lifecycle,
    dispose(): void {
      try {
        assembled.lifecycle.dispose();
      } finally {
        runtime.dispose();
      }
    },
  };
  const supervision = {
    ...runtime,
    nativeWindowKey: (received: KeyObject | undefined) => resolveSupervisedNativeWindowKey(received, runtime.windowPublicKey),
  };
  return { ...assembled, lifecycle, supervision };
}
