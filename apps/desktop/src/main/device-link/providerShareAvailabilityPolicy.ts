import { disableShareAvailability } from './providerShareAvailabilityTransport.js';
import { createAvailabilityPolicy } from './providerShareAvailabilityPolicyCore.js';
export const { withAvailabilityPolicyLock, rememberAvailabilityShare, withAvailabilityPolicyMutation, hasAgentNetPoolRegistration } =
  createAvailabilityPolicy(disableShareAvailability, {
    disableAgentNetPool: async shareId => (await import('./agentNetPoolPolicy.js')).disableAgentNetPoolPolicy(shareId),
  });
