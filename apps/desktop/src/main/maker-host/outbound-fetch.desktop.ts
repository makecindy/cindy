import { createOutboundTransport } from './outbound-fetch.js';
import { createMakerLogger } from './logger-adapter.js';
import { resolveDesktopOutboundProxy } from './outbound-proxy-resolver.js';
export type { ResolveOutboundDispatcherOptions } from './outbound-fetch.js';

export const { resolveConnectOptions, rewritePinnedProxyDispatchOptions, createPinnedProxyDispatcher, guardedOutboundFetch, resolveOutboundDispatcher, outboundFetch, outboundUndiciFetch, admittedOutboundUndiciFetch, createOutboundHttpAgent, resetOutboundFetchStateForTest } = createOutboundTransport(resolveDesktopOutboundProxy, createMakerLogger('outbound-fetch'));
