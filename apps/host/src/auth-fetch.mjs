import { hostOutbound } from './outbound.mjs';

export const hostAuthFetch = (input, init) => hostOutbound.outboundFetch(input, init);
