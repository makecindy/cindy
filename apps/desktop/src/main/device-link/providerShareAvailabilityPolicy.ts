import { disableShareAvailability } from './providerShareAvailabilityTransport.js';
import { createAvailabilityPolicy } from './providerShareAvailabilityPolicyCore.js';
export const { withAvailabilityPolicyLock, rememberAvailabilityShare, withAvailabilityPolicyMutation, hasAgentNetPoolRegistration, setAgentNetPoolDisabler } =
  createAvailabilityPolicy(disableShareAvailability);
