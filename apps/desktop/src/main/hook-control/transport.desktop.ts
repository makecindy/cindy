import { createOutboundHttpAgent } from '../maker-host/outbound-fetch.desktop.js';
import { createHookTransport, type HookTransportOpts } from './transport.js';

export function createDesktopHookTransport(options: HookTransportOpts) {
  return createHookTransport(options, { resolveOutboundAgent: createOutboundHttpAgent });
}
