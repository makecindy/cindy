import {
  createRegionalChannelsRuntime,
  type RegionalImChannel,
} from '../../agent/wave4/regionalChannelsCore.js';
import type { HostAssemblySources } from '../context.js';
import type { ImServices } from './im.js';
import { wireWave4ImRegionalProduction, type Wave4ImRegionalProductionServices } from '../im-regional-production-source.js';
import type { SharedWiringServices } from './services.js';

export type Wave4ImRegionalServices = Pick<
  SharedWiringServices,
  | 'account'
  | 'admission'
  | 'captureOwnerCredentials'
  | 'captureWave4'
  | 'eventHub'
  | 'hostLog'
  | 'ownerBoundary'
  | 'profileDir'
  | 'profileHolds'
  | 'taskWriteAdmission'
> & Pick<ImServices, 'telegram'> & Wave4ImRegionalProductionServices;

export function wireWave4ImRegional(ports: Wave4ImRegionalServices) {
  let regional: ReturnType<typeof createRegionalChannelsRuntime> | undefined;
  const runtime = () => regional ??= createRegionalChannelsRuntime({
    profileDir: ports.profileDir,
    admission: () => ports.admission,
    readOwnerStamp: () => ports.taskWriteAdmission.readOwnerStamp(),
    readRealm: () => ports.account.realm,
    isOwnerBoundaryPending: () => ports.taskWriteAdmission.isOwnerBoundaryPending(),
    assertWritable: () => ports.taskWriteAdmission.assertWritable(),
    holdGeneration: () => ports.taskWriteAdmission.profileHoldGeneration(),
    telegram: () => ports.telegram,
    credentials: authorize => ports.captureOwnerCredentials('codec', authorize),
    publish: event => ports.eventHub.publish(event),
    captureScope: request => ports.captureWave4(request)?.scope ?? null,
    subscribeHold: listener => typeof ports.profileHolds?.subscribe === 'function'
      ? ports.profileHolds.subscribe(listener)
      : () => undefined,
    subscribeOwnerStop: listener => typeof ports.ownerBoundary?.onStop === 'function'
      ? ports.ownerBoundary.onStop(listener)
      : () => undefined,
    log: ports.hostLog,
  });

  return {
    captureRegionalImChannel(request, channel: RegionalImChannel) {
      return runtime().invoke(request, channel);
    },
    ...wireWave4ImRegionalProduction(ports),
  } satisfies Pick<HostAssemblySources, 'captureRegionalImChannel' | 'imRegionalProduction'>;
}
