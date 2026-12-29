import { disableShareAvailability } from './providerShareAvailabilityTransport.js';
import { createAvailabilityPolicy } from './providerShareAvailabilityPolicyCore.js';
import { disableAgentNetPoolPolicy } from './agentNetPoolPublish.js';
export const { withAvailabilityPolicyLock, rememberAvailabilityShare, withAvailabilityPolicyMutation, hasAgentNetPoolRegistration } =
  createAvailabilityPolicy(disableShareAvailability, { disableAgentNetPool: disableAgentNetPoolPolicy });
