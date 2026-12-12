import { webContents as electronWebContents } from 'electron';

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

export function getRsbBrowserBridge(): TabRegistry {
  if (!registry) {
    registry = new TabRegistry({
      lookupWebContents: (id) => electronWebContents.fromId(id) ?? null,
      logger,
    });
  }
  return registry;
}

export function _resetRsbBrowserBridgeForTests(): void {
  registry = null;
}
