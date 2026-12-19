import {
  createRegionalChannelsRuntime,
  type RegionalImChannel,
} from '../../agent/wave4/regionalChannelsCore.js';
import type { HostAssemblySources } from '../context.js';
import type { ImServices } from './im.js';
import type { PluginsServices } from './plugins.js';
import type { ProfileModelsServices } from './profile-models.js';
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
> & Pick<ImServices, 'telegram'>
  & Partial<Pick<PluginsServices, 'layout'>>
  & Partial<Pick<ProfileModelsServices, 'profileWritableListeners'>>;

export function wireWave4ImRegional(ports: Wave4ImRegionalServices) {
  let regional: ReturnType<typeof createRegionalChannelsRuntime> | undefined;
  const runtime = () => regional ??= createRegionalChannelsRuntime({
    profileDir: ports.profileDir,
    version: typeof ports.layout?.version === 'string' ? ports.layout.version : undefined,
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
    subscribeProfileWritable: listener => {
      const listeners = ports.profileWritableListeners;
      if (!listeners || typeof listeners.add !== 'function' || typeof listeners.delete !== 'function') {
        return () => undefined;
      }
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeOwnerStop: listener => typeof ports.ownerBoundary?.onStop === 'function'
      ? ports.ownerBoundary.onStop(listener)
      : () => undefined,
    log: ports.hostLog,
  });

  return {
    captureRegionalImChannel(request, channel: RegionalImChannel) {
      return runtime().invoke(request, channel);
    },
  } satisfies Pick<HostAssemblySources, 'captureRegionalImChannel'>;
}
