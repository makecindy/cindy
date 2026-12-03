import { contextBridge } from 'electron';
import {
  createPluginPageLifecycleApi,
  type GhostPageLifecycleIpc,
} from './ghostPageLifecycleBridge';
import { createPluginPageModelPickerApi } from './ghostPageModelPickerBridge';

export interface ExposeGhostPageUiOptions {
  isMainFrame?: boolean;
  exposeInMainWorld?: (apiKey: string, api: unknown) => void;
  ipc?: GhostPageLifecycleIpc;
}

// Installed only by Main on approved plugin page main frames. No general IPC or host data access.
export function exposeGhostPageUi(options: ExposeGhostPageUiOptions = {}): boolean {
  const isMainFrame = options.isMainFrame ?? Boolean(process.isMainFrame);
  if (!isMainFrame) return false;
  const expose =
    options.exposeInMainWorld ?? contextBridge.exposeInMainWorld.bind(contextBridge);
  expose('cindyUI', {
    ...createPluginPageModelPickerApi(),
    ...createPluginPageLifecycleApi(options.ipc),
  });
  return true;
}

exposeGhostPageUi();
