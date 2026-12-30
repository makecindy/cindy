import { activeRegionalWecomPublisher, resolveActiveRegionalImOperation } from '../../agent/wave4/imAccountBoundaryOwners.js';
import {
  createRegionalChannelsRuntime,
  type RegionalChannelsOverrides,
  type RegionalImChannel,
} from '../../agent/wave4/regionalChannelsCore.js';
import type { RegionalRegistrationOverrides } from '../../agent/wave4/regionalRegistrationCore.js';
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
> & Partial<Pick<SharedWiringServices, 'captureOwnerDecrypt'>> & Pick<ImServices, 'telegram'> & Wave4ImRegionalProductionServices;

export function wireWave4ImRegional(
  ports: Wave4ImRegionalServices,
  overrides?: RegionalChannelsOverrides,
  registrationOverrides?: RegionalRegistrationOverrides,
) {
  const production = wireWave4ImRegionalProduction(ports, registrationOverrides);
  const requireRegionalHandover = Object.hasOwn(ports, 'requireRegionalHandover')
    ? ports.requireRegionalHandover
    : production.imRegionalProduction.isAttachedHost;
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
    readCredentials: authorize => ports.captureOwnerDecrypt?.(authorize) ?? null,
    publish: event => ports.eventHub.publish(event),
    captureScope: request => ports.captureWave4(request)?.scope ?? null,
    delegateRegional: (request, channel) => resolveActiveRegionalImOperation(
      ports.profileDir,
      ports.taskWriteAdmission.readOwnerStamp(),
      request,
      channel,
    ),
    requireRegionalHandover,
    subscribeHold: listener => typeof ports.profileHolds?.subscribe === 'function'
      ? ports.profileHolds.subscribe(listener)
      : () => undefined,
    subscribeOwnerStop: listener => typeof ports.ownerBoundary?.onStop === 'function'
      ? ports.ownerBoundary.onStop(listener)
      : () => undefined,
    log: ports.hostLog,
  }, overrides);

  return {
    captureRegionalImChannel(request, channel: RegionalImChannel) {
      return runtime().invoke(request, channel);
    },
    async publishWecomNotification(markdown, check, beforeSend) {
      check();
      const publish = activeRegionalWecomPublisher(ports.profileDir, ports.taskWriteAdmission.readOwnerStamp());
      await (publish ? publish(markdown, check, beforeSend) : runtime().publishWecom(markdown, check, beforeSend));
    },
    ...production,
  } satisfies Pick<HostAssemblySources, 'captureRegionalImChannel' | 'publishWecomNotification' | 'captureRegionalRegistration' | 'imRegionalProduction'>;
}
