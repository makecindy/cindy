import { isHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcBinding } from './index.js';

export interface MakerWorkerPermissionDeps {
  readonly getWorkerPermissionSeed: () => { seedWorkerPermissionMode(mode: unknown): Promise<boolean> } | null;
}

export function makerWorkerPermissionIpcBindings(deps: MakerWorkerPermissionDeps): Record<string, HostIpcBinding> {
  return {
    'maker:sync-worker-creation-prefs': async ([snapshot], ctx) => {
      if (!snapshot || typeof snapshot !== 'object') return;
      const { workerPermissionMode, ownerStamp } = snapshot as { workerPermissionMode?: unknown; ownerStamp?: unknown };
      if (!isHostIpcOwnerStamp(ownerStamp)) return;
      if (ownerStamp.dataOwnerId !== ctx.owner.dataOwnerId || ownerStamp.ownerGeneration !== ctx.owner.ownerGeneration) return;
      await deps.getWorkerPermissionSeed()?.seedWorkerPermissionMode(workerPermissionMode);
    },
  };
}
