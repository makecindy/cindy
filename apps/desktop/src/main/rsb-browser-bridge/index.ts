/**
 * RSB browser bridge — main-process module entry.
 *
 * Phase 2 wires the renderer's `<webview>` tabs to a main-side registry so
 * Phase 3 backends can drive them via Electron debugger / capturePage / etc.
 * See `registry.ts` for the in-memory model and `ipc.ts` for the IPC contract.
 *
 * Singleton lifetime: created on first `getRsbBrowserBridge()` call, lives for
 * the main process. There is exactly one tab registry per app instance.
 */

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

/**
 * Lazy singleton. Created on first call (typically from bootstrap when
 * registering the IPC handlers). All Phase 3 backends consume this exact
 * instance.
 */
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
      // Invalidation precedes the synchronous commit. Read its result after
      // that stack, preserving retention through same-owner projection repairs.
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

/** Test-only reset. */
export function _resetRsbBrowserBridgeForTests(): void {
  unsubscribeOwner?.();
  unsubscribeOwner = null;
  registry = null;
}
