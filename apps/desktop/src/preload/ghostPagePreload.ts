import { contextBridge } from 'electron';
import { createPluginPageLifecycleApi } from './ghostPageLifecycleBridge';
import { createPluginPageModelPickerApi } from './ghostPageModelPickerBridge';

// Installed only by Main on approved plugin page main frames. No general IPC or host data access.
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('cindyUI', {
    ...createPluginPageModelPickerApi(),
    ...createPluginPageLifecycleApi(),
  });
}
