import type { Maker } from '@cindy/maker-core';

import { createPiPackageStore } from '../../../desktop/src/main/maker-host/piPackageStoreCore.js';
import { createPiManagedPackageMutation } from '../../../desktop/src/main/maker-host/piManagedPackageMutationCore.js';
import {
  captureLocalPiPackageRuntimeInvalidationSnapshot,
  invalidateLocalPiPackageRuntimesForObservedChange,
  settleLocalPiPackageRuntimeSnapshot,
  type PiPackageRuntimeInvalidationSnapshot,
} from '../../../desktop/src/main/maker-host/pi-package-runtime-invalidation.js';
import { createLogger } from '../../../desktop/src/main/logger.js';

const log = createLogger('host-pi-packages');

class HostPiCoreUpdateUnsupportedError extends Error {
  constructor() { super('The Host does not update the Pi core yet'); }
}

export function createHostPiPackages(options: {
  userDataDir: string;
  piBinaryPath: string | null;
  onChanged?: () => void;
  assertWritable?: () => void;
  isProfileHeld?: () => boolean;
}) {
  const store = createPiPackageStore({
    getUserDataDir: () => options.userDataDir,
    getReadyBinaryPath: () => options.piBinaryPath ?? undefined,
    updateReadyPiBinary: async () => { throw new HostPiCoreUpdateUnsupportedError(); },
    piBinaryUpdateFailureStage: (error) => (error instanceof HostPiCoreUpdateUnsupportedError ? 'unsupported' : undefined),
    assertWritable: options.assertWritable,
    isProfileHeld: options.isProfileHeld,
  });
  const mutation = createPiManagedPackageMutation(store);
  let _maker: Maker | null = null;
  let stopObserving: (() => void) | null = null;

  const pendingPiPackageRuntimeSnapshots: PiPackageRuntimeInvalidationSnapshot[] = [];
  const onPiManagedPackageMutationCommitted = async (phase: 'commit' | 'post-build' = 'commit') => {
    const maker = _maker;
    if (!maker) return;
    const snapshot = await captureLocalPiPackageRuntimeInvalidationSnapshot(maker);
    if (phase === 'post-build' && pendingPiPackageRuntimeSnapshots.length > 0) {
      pendingPiPackageRuntimeSnapshots[pendingPiPackageRuntimeSnapshots.length - 1] = snapshot;
    } else {
      pendingPiPackageRuntimeSnapshots.push(snapshot);
    }
  };
  const onPiManagedPackageMutationSettled: NonNullable<import('@cindy/maker-core').AgentDeps['onPiManagedPackageMutationSettled']> =
    async (callerSessionId, publishOutcome, createRetirementFailureEvent) => {
      const partial = () => publishOutcome({
        runtimeConvergence: 'partial',
        recoveryAction: 'restart-cindy-to-refresh-packages',
      });
      const maker = _maker;
      const snapshot = pendingPiPackageRuntimeSnapshots.shift();
      if (!maker || !snapshot) {
        partial();
        return;
      }
      await settleLocalPiPackageRuntimeSnapshot(maker, snapshot, callerSessionId, publishOutcome, createRetirementFailureEvent);
    };

  return {
    store,
    getMaker: () => _maker,
    deps: {
      resolvePiManagedPackageResources: store.resolveManagedPiPackageResources,
      resolvePiNativePackagePaths: store.resolveManagedPiNativePackagePaths,
      mutatePiManagedPackage: (request: Parameters<typeof mutation.mutateAuthorizedPiManagedPackage>[0]) =>
        mutation.mutateAuthorizedPiManagedPackage(request, undefined, {
          onRuntimeInvalidationPublished: onPiManagedPackageMutationCommitted,
        }),
      onPiManagedPackageMutationSettled,
    },
    attachMaker(maker: Maker): void {
      _maker = maker;
      stopObserving?.();
      stopObserving = store.onPiPackagesChanged((origin) => {
        options.onChanged?.();
        void invalidateLocalPiPackageRuntimesForObservedChange(maker, origin)
          .then((invalidation) => {
            if (invalidation && invalidation.failedSessionIds.length > 0) {
              log.warn('Cross-process Pi package change did not retire every local runtime', {
                failedSessionIds: invalidation.failedSessionIds,
              });
            }
          })
          .catch((error) => {
            log.warn('Cross-process Pi package runtime invalidation failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          });
      });
    },
    close(): Promise<void> {
      stopObserving?.();
      stopObserving = null;
      _maker = null;
      return store.close();
    },
  };
}
