import { contextBridge, ipcRenderer } from 'electron';
import { MINI_EVENT, type MiniBridge, type MiniFlight } from '../shared/catMini';
const bridge: MiniBridge = {
  subscribe(listener) {
    const next = (_event: unknown, view: import('../shared/catMini').MiniView) => listener(view);
    ipcRenderer.on('cat-mini:view', next);
    return () => {
      ipcRenderer.removeListener('cat-mini:view', next);
    };
  },
  onFlight(listener) {
    const next = (_event: unknown, flight: MiniFlight) => listener(flight);
    ipcRenderer.on('cat-mini:flight', next);
    return () => {
      ipcRenderer.removeListener('cat-mini:flight', next);
    };
  },
  onCursor(listener) {
    const next = (_event: unknown, dx: number, dy: number) => listener(dx, dy);
    ipcRenderer.on('cat-mini:cursor', next);
    return () => {
      ipcRenderer.removeListener('cat-mini:cursor', next);
    };
  },
  onListenOffset(listener) {
    const next = (_event: unknown, offset: import('../shared/catMini').MiniOffset | null) =>
      listener(offset);
    ipcRenderer.on('cat-mini:listen-offset', next);
    return () => {
      ipcRenderer.removeListener('cat-mini:listen-offset', next);
    };
  },
  fly: (id, x, y) => ipcRenderer.send('cat-mini:fly', id, x, y),
  landed: (id) => ipcRenderer.invoke(MINI_EVENT, 'landed', id),
  pendingFlight: () => ipcRenderer.invoke(MINI_EVENT, 'pending-flight'),
  view: () => ipcRenderer.invoke(MINI_EVENT, 'view'),
  focus: () => ipcRenderer.invoke(MINI_EVENT, 'focus'),
  onBlur(listener) {
    const onBlur = () => listener();
    ipcRenderer.on('cat-mini:blur', onBlur);
    return () => {
      ipcRenderer.removeListener('cat-mini:blur', onBlur);
    };
  },
  ready: () => ipcRenderer.invoke(MINI_EVENT, 'ready'),
  shape: (rects) => ipcRenderer.invoke(MINI_EVENT, 'shape', rects),
  voice: (owner, id, audio) => ipcRenderer.invoke(MINI_EVENT, 'voice', owner, id, audio),
  listening: (owner, id) => ipcRenderer.invoke(MINI_EVENT, 'listening', owner, id),
  drag: (phase, x, y) => ipcRenderer.send('cat-mini:drag', phase, x, y),
  disable: () => ipcRenderer.invoke(MINI_EVENT, 'disable'),
  open: (owner, id) => ipcRenderer.invoke(MINI_EVENT, 'open', owner, id),
  send: (owner, id, text) => ipcRenderer.invoke(MINI_EVENT, 'send', owner, id, text),
};
contextBridge.exposeInMainWorld('catMini', bridge);
