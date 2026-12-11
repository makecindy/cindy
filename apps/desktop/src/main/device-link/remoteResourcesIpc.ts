import { ipcMain } from 'electron';
import { remoteResourceRegistry } from './remoteResourceRegistry.js';
import { registerRemoteResourceHandlers } from './remoteResourcesCore.js';
export { __testing } from './remoteResourcesCore.js';

export function registerRemoteResourcesIpc(): void {
  registerRemoteResourceHandlers(ipcMain, remoteResourceRegistry);
}
