import { contextBridge, ipcRenderer } from 'electron';
const listen = (channel: string, callback: (payload: unknown) => void) => {
  const listener = (_event: unknown, payload: unknown) => callback(payload);
  ipcRenderer.on(channel, listener); return () => ipcRenderer.removeListener(channel, listener);
};
contextBridge.exposeInMainWorld('electronAPI', { ghosts: {
  onConfirmRequest: (callback: (payload: unknown) => void) => listen('fixture:confirm', callback),
  onConfirmDismissed: (callback: (payload: unknown) => void) => listen('fixture:dismiss', callback),
  resolveConfirm: (requestId: string, confirmed: boolean) => ipcRenderer.invoke('fixture:resolve', requestId, confirmed),
} });
contextBridge.exposeInMainWorld('fixture', { ready: () => ipcRenderer.send('fixture:ready'), sandboxed: process.sandboxed, contextIsolated: process.contextIsolated });
