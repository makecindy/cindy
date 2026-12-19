import { createCloudInstanceOnboarding } from './onboarding';
import { createCloudInstanceLogin, type CloudLoginDependencies } from './login';
import { createCloudInstanceControl } from './instanceControl';
import { createCloudSessionOperations, type CloudSessionPorts } from './cloudSessionOperationsCore';
import { createCloudAuthorizationCallback } from './authorizationCallback';

export type { CloudClientCaller } from './cloudSessionOperationsCore';

export function createCloudSettingsService(deps: Omit<CloudSessionPorts, 'createCallback'> & {
  openExternal?: (url: string) => Promise<void>;
  loginAuth?: CloudLoginDependencies['loginAuth'];
}) {
  const instances = createCloudInstanceControl(deps);
  const onboarding = createCloudInstanceOnboarding(deps);
  const login = createCloudInstanceLogin(deps);
  const sessions = createCloudSessionOperations({ ...deps, createCallback: createCloudAuthorizationCallback });
  return {
    ...sessions,
    instanceAccess: onboarding.access,
    instanceList: onboarding.list,
    instanceCapacity: onboarding.capacity,
    instanceClaim: onboarding.claim,
    instanceInitialize: onboarding.initialize,
    instanceLoginStart: login.start,
    instanceLoginDispatch: login.dispatch,
    instanceLoginPoll: login.poll,
    instanceLoginClose: login.close,
    instanceRead: instances.read,
    instancePower: instances.power,
    instanceUpgrade: instances.upgrade,
    instancePolicy: instances.policy,
    invalidate(callerId?: number) {
      sessions.invalidate(callerId);
      instances.invalidate(callerId);
      onboarding.invalidate(callerId);
      login.invalidate(callerId);
    },
  };
}
