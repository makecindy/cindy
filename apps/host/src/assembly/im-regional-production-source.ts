import type { hostRuntimeLayout } from '../runtime-layout.mjs';
import type { HostAssemblySources } from './context.js';
import {
  createHostImRegionalProductionLifecycle,
  type HostImRegionalProductionLifecyclePorts,
} from './im-regional-production.js';
import type { ImServices } from './wiring/im.js';
import type { SharedWiringServices } from './wiring/services.js';

export type Wave4ImRegionalProductionServices = Pick<
  SharedWiringServices,
  | 'account'
  | 'admission'
  | 'eventHub'
  | 'hostLog'
  | 'ownerBoundary'
  | 'profileDir'
  | 'profileHolds'
  | 'taskWriteAdmission'
> & Partial<Pick<
  SharedWiringServices,
  | 'inputQueue'
  | 'ownerConfirmations'
  | 'targetedConfirmations'
>> & Partial<{
  readonly assertHostIpcWritable: () => void;
  readonly layout: Pick<ReturnType<typeof hostRuntimeLayout>, 'version' | 'packaged'>;
  readonly profileWritableListeners: Set<() => void>;
}> & Pick<ImServices, 'telegram'>;

type Admission = NonNullable<ReturnType<HostImRegionalProductionLifecyclePorts['admission']>>;

export function wireWave4ImRegionalProduction(ports: Wave4ImRegionalProductionServices) {
  const imRegionalProduction = createHostImRegionalProductionLifecycle({
    profileDir: ports.profileDir,
    version: ports.layout?.version ?? '0.0.0',
    isPackaged: ports.layout?.packaged ?? false,
    eventHub: ports.eventHub,
    log: ports.hostLog,
    admission: () => {
      const lease = ports.admission;
      return lease && 'assertDeliveryCurrent' in lease ? lease as Admission : null;
    },
    realm: () => ports.account.realm,
    holdGeneration: () => typeof ports.inputQueue?.profileHoldGeneration === 'function'
      ? ports.inputQueue.profileHoldGeneration()
      : ports.taskWriteAdmission.profileHoldGeneration(),
    assertWritable: () => (ports.assertHostIpcWritable ?? ports.taskWriteAdmission.assertWritable)(),
    telegram: () => ports.telegram,
    confirmations: () => ports.ownerConfirmations ?? ports.targetedConfirmations ?? null,
    subscribeOwnerStop: typeof ports.ownerBoundary?.onStop === 'function'
      ? listener => ports.ownerBoundary.onStop(listener)
      : undefined,
    subscribeHold: typeof ports.profileHolds?.subscribe === 'function'
      ? listener => ports.profileHolds.subscribe(listener)
      : undefined,
    addReleaseGate: typeof ports.profileHolds?.addReleaseGate === 'function'
      ? gate => ports.profileHolds.addReleaseGate(gate)
      : undefined,
    subscribeProfileWritable: ports.profileWritableListeners instanceof Set
      ? listener => {
        const listeners = ports.profileWritableListeners!;
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      }
      : undefined,
  });
  return { imRegionalProduction } satisfies Pick<HostAssemblySources, 'imRegionalProduction'>;
}
