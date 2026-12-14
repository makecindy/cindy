import { app, session } from 'electron';

import type { OutboundProxyResolver } from '@cindy/anthropic-compat-proxy';

import { invalidateCliProxyBridgeCache } from './cli-proxy-bridge.js';
import { createOutboundProxyResolver } from './outboundProxyResolverCore.js';
import { readOutboundProxyBypassSettings } from './outbound-proxy-bypass-store.js';

export {
  parseChromiumProxyResult,
  type ChromiumProxyVerdict,
  type OutboundPathKind,
  type OutboundPathSnapshot,
  type OutboundPathUnknownReason,
} from './outboundProxyResolverCore.js';

const desktopOutboundProxyResolver = createOutboundProxyResolver({
  isAppReady: () => app.isReady(),
  getProxySession: () => session.defaultSession,
  readBypassDomains: () => readOutboundProxyBypassSettings().domains,
});

export const resolveDesktopOutboundProxy: OutboundProxyResolver =
  desktopOutboundProxyResolver.resolveDesktopOutboundProxy;

export const getOutboundPathSnapshotFor = desktopOutboundProxyResolver.getOutboundPathSnapshotFor;

export function invalidateDesktopOutboundProxyCache(): void {
  desktopOutboundProxyResolver.invalidateOutboundProxyCache();
  invalidateCliProxyBridgeCache();
}

export const resetOutboundProxyResolverStateForTest =
  desktopOutboundProxyResolver.resetOutboundProxyResolverStateForTest;
