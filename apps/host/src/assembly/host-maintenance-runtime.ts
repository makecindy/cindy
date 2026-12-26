import { randomUUID } from 'node:crypto';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  bootSupervisedHostMaintenance,
  createHostMaintenanceBridge,
  type HostMaintenanceBridge,
  type SupervisedHostMaintenanceSession,
} from '../agent/wave4/hostMaintenanceBootstrapCore.js';
import { createDbMaintenanceStartup } from '../agent/wave4/dbMaintenanceStartupCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import type { MaintenanceDrain } from '../maintenance-drain.js';

export interface HostMaintenanceBootstrapState {
  readonly supervised: SupervisedHostMaintenanceSession | null;
  readonly instanceId: string;
}

export async function bootHostMaintenanceRuntime(
  env: NodeJS.ProcessEnv = process.env,
): Promise<HostMaintenanceBootstrapState> {
  const supervised = await bootSupervisedHostMaintenance(env);
  return {
    supervised,
    instanceId: supervised?.instanceId ?? randomUUID(),
  };
}

export function assembleHostMaintenanceRuntime(options: {
  readonly bootstrap: HostMaintenanceBootstrapState;
  readonly profileDir: string;
  readonly drain: MaintenanceDrain;
  readonly readOwnerStamp: () => HostIpcOwnerStamp | null;
  readonly isCurrentOwner: () => boolean;
  readonly stopThisInstance: () => void;
}) {
  const bridge: HostMaintenanceBridge = createHostMaintenanceBridge({
    profileDir: options.profileDir,
    instanceId: options.bootstrap.instanceId,
    supervised: options.bootstrap.supervised,
    drain: options.drain,
    readOwnerStamp: options.readOwnerStamp,
    isCurrentOwner: options.isCurrentOwner,
    stopThisInstance: options.stopThisInstance,
  });

  const databaseStartup = createDbMaintenanceStartup({
    handover: () => bridge.dbStartupHandover(),
    readOwnerStamp: options.readOwnerStamp,
    log: createLogger('db-maintenance-startup'),
  });
  const windowKeyFeed = options.bootstrap.supervised?.windowKeyFeed;
  return {
    bridge,
    windowPublicKey: options.bootstrap.supervised?.windowPublicKey,
    openDatabasePorts: (ownerId: string) => ({
      ...bridge.openDatabasePorts(ownerId),
      ...databaseStartup.openDatabasePorts(ownerId),
    }),
    databaseMaintenance: { bridge, drain: options.drain, startup: databaseStartup, profileDir: options.profileDir },
    serverHooks() {
      return {
        ...(bridge.maintenanceControl ? { maintenanceControl: bridge.maintenanceControl } : {}),
        ...(windowKeyFeed
          ? {
              resolveNativeWindowPublicKey: () => windowKeyFeed.current(),
              onNativeWindowKeyChange: (listener: () => void) => windowKeyFeed.onChange(listener),
            }
          : {}),
      };
    },
    dispose: () => {
      windowKeyFeed?.close();
      databaseStartup.dispose();
      bridge.dispose();
    },
  };
}
