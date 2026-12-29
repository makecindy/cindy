import { disableShareAvailability } from './providerShareAvailabilityTransport.js';
import { createAvailabilityPolicy } from './providerShareAvailabilityPolicyCore.js';
import { disableAgentNetPoolShare } from './agentNetPoolDisabler.js';
export const { withAvailabilityPolicyLock, rememberAvailabilityShare, withAvailabilityPolicyMutation, hasAgentNetPoolRegistration } =
  createAvailabilityPolicy(disableShareAvailability, { disableAgentNetPool: disableAgentNetPoolShare });
