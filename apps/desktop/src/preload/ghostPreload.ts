import { contextBridge, ipcRenderer } from 'electron';
import { createGhostPageBridge } from '../shared/ghostPageBridge';

const bridge = createGhostPageBridge({
  supportsDownloadConfirm: true,
  ping: () => ipcRenderer.invoke('ghost-pipe:ping'),
  send: payload => ipcRenderer.invoke('ghost-pipe:send', payload),
}, { errorTransport: 'plain-data' });
ipcRenderer.on('ghost-pipe:message', (_event, payload: unknown) => bridge.deliver(payload));
contextBridge.exposeInMainWorld('__cindyBridge__', bridge.api);
