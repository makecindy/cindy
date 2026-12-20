import { throwIpcError } from '../utils/ipcValidate.js';

export const EMBEDDED_PLUGIN_RUNTIME_OWNED_BY_HOST_REASON =
  'Plugin runtime is owned by Cindy Host in attached mode';

export const HOST_PLUGIN_PIPE_STOPPED_MESSAGE = 'PLUGIN_RUNTIME_STOPPED';
export const HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE = 'PLUGIN_PAGE_UNAVAILABLE';

export function isEmbeddedPluginLogicAllowed(hostOwned: boolean): boolean {
  return !hostOwned;
}

export function embeddedPluginRuntimeBlockedReason(hostOwned: boolean): string | null {
  return hostOwned ? EMBEDDED_PLUGIN_RUNTIME_OWNED_BY_HOST_REASON : null;
}

export function assertEmbeddedPluginPipeOwner(hostOwned: boolean): void {
  if (hostOwned) {
    throwIpcError('UNSUPPORTED_CAPABILITY', EMBEDDED_PLUGIN_RUNTIME_OWNED_BY_HOST_REASON);
  }
}
