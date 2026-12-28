import { webContents as electronWebContents } from 'electron';

import { getActiveAppSession, getDataOwnerLifetime, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { TabRegistry } from './registry.js';

export { TabRegistry } from './registry.js';
export type { TabRecord } from './registry.js';
export {
  registerRsbBrowserBridgeIpc,
  _resetRsbBrowserBridgeIpcForTests,
  type RegisterRsbBrowserBridgeOptions,
} from './ipc.js';
export {
  dispatchTabOp,
  registerTabOpResultHandler,
  _resetRendererBridgeForTests,
  type RendererBridgeOptions,
} from './renderer-bridge.js';
export {
  getActiveRsbSessionId,
  setActiveRsbSessionId,
  onActiveRsbSessionIdChange,
  _resetActiveRsbSessionForTests,
} from './active-session.js';

const logger = createLogger('rsb-browser-bridge');

let registry: TabRegistry | null = null;
let unsubscribeOwner: (() => void) | null = null;

export function getRsbBrowserBridge(): TabRegistry {
  if (!registry) {
    let lifetime = getDataOwnerLifetime();
    registry = new TabRegistry({
      lookupWebContents: (id) => electronWebContents.fromId(id) ?? null,
      logger,
      retentionAllowed: () => lifetime === getDataOwnerLifetime()
        && !isAppSessionBoundaryPending() && getActiveAppSession().mode !== 'signed-out',
    });
    const subscribedRegistry = registry;
    unsubscribeOwner = onAppSessionInvalidated(() => {
      queueMicrotask(() => {
        if (registry !== subscribedRegistry) return;
        const next = getDataOwnerLifetime();
        if (next !== lifetime || getActiveAppSession().mode === 'signed-out') subscribedRegistry.revokeRetentions();
        lifetime = next;
      });
    });
  }
  return registry;
}

export function _resetRsbBrowserBridgeForTests(): void {
  unsubscribeOwner?.();
  unsubscribeOwner = null;
  registry = null;
}
