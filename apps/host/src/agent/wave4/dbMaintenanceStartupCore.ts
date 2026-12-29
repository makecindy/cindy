import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { OpenOwnerDatabaseOptions } from '../../../../desktop/src/main/localDb/startupCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createHostDbSlimmingStartupController, type HostDbSlimmingStartupTarget } from './databaseSlimmingStartupCore.js';
import { createDbSlimmingStartupHandoverGate, type DbSlimmingStartupHandoverOptions } from './dbSlimmingStartupHandoverCore.js';

type Controller = ReturnType<typeof createHostDbSlimmingStartupController>;
export type DbMaintenanceStartupHandover = Pick<DbSlimmingStartupHandoverOptions, 'resolveSuccessor' | 'writerCheck'>;

export interface DbMaintenanceStartupPort {
  readonly origin: HostDbSlimmingStartupTarget;
  current(): HostDbSlimmingStartupTarget | null;
  cancel(target: HostDbSlimmingStartupTarget, beforeCommit: () => void): Promise<boolean>;
}

export interface DbMaintenanceStartupOptions {
  readonly handover: () => DbMaintenanceStartupHandover | null;
  readonly readOwnerStamp: () => HostIpcOwnerStamp | null;
  readonly runMaintenance?: Parameters<typeof createHostDbSlimmingStartupController>[0]['runMaintenance'];
  readonly log?: DbSlimmingStartupHandoverOptions['log'];
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Same-generation database maintenance startup job is unavailable');
}

const unsupervised: DbMaintenanceStartupHandover = {
  resolveSuccessor: async () => undefined,
  writerCheck: () => async () => {
    throw new Error('Missing writer handover');
  },
};

export function createDbMaintenanceStartup(options: DbMaintenanceStartupOptions) {
  let generation = 0;
  let active: Controller | null = null;
  let disposed = false;

  function controllerFor(ownerId: string): Controller | null {
    return !disposed && active && active.ownerId === ownerId ? active : null;
  }

  return {
    openDatabasePorts(ownerId: string): Pick<OpenOwnerDatabaseOptions, 'runStartupSlimming'> {
      if (disposed) unavailable();
      active?.retire();
      const controller = createHostDbSlimmingStartupController({
        generation: ++generation,
        ownerId,
        runMaintenance: options.runMaintenance,
      });
      active = controller;
      const supervised = options.handover();
      const handover = supervised ?? unsupervised;
      return {
        runStartupSlimming: createDbSlimmingStartupHandoverGate({
          resolveSuccessor: handover.resolveSuccessor,
          writerCheck: handover.writerCheck,
          discardUnclaimedRequests: supervised !== null,
          ...(options.log ? { log: options.log } : {}),
          run: (args) => controller.runStartupSlimming(args),
        }),
      };
    },
    startupPort(ownerId: string): DbMaintenanceStartupPort | null {
      return controllerFor(ownerId)?.startupPort() ?? null;
    },
    current(ownerId: string): HostDbSlimmingStartupTarget | null {
      return controllerFor(ownerId)?.current() ?? null;
    },
    async cancelBeforeReady(owner: HostIpcOwnerStamp, signal: AbortSignal, assertScope: () => void): Promise<{ cancelled: boolean }> {
      signal.throwIfAborted();
      const ownerId = owner.dataOwnerId;
      const controller = ownerId ? controllerFor(ownerId) : null;
      const sameOwner = () => {
        const live = options.readOwnerStamp();
        return Boolean(
          controller &&
            active === controller &&
            !disposed &&
            live?.dataOwnerId === ownerId &&
            live.ownerGeneration === owner.ownerGeneration,
        );
      };
      if (!controller || !sameOwner()) unavailable();
      assertScope();
      const port = controller.startupPort();
      const live = port.current();
      if (!live || live.jobId === null) return { cancelled: false };
      const cancelled = await port.cancel(live, () => {
        signal.throwIfAborted();
        if (!sameOwner()) unavailable();
        assertScope();
      });
      return { cancelled };
    },
    dispose(): void {
      disposed = true;
      active?.retire();
      active = null;
    },
  };
}

export type DbMaintenanceStartup = ReturnType<typeof createDbMaintenanceStartup>;
