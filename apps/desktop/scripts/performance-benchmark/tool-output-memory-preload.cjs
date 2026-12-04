/* eslint-disable @typescript-eslint/no-require-imports */
/* global require */
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('__h5Bridge', {
  onResult(callback) {
    const listener = (_event, text) => callback(typeof text === 'string' ? text : null);
    ipcRenderer.on('h5:result', listener);
    return () => ipcRenderer.removeListener('h5:result', listener);
  },
});
