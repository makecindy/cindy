import { ipcRenderer } from 'electron';

export function createLatchedBooleanBridge(channel: string) {
  let latest = false;
  const listeners = new Set<(value: boolean) => void>();
  ipcRenderer.on(channel, (_event, value: unknown) => {
    if (typeof value !== 'boolean' || value === latest) return;
    latest = value;
    for (const listener of listeners) listener(value);
  });
  return (listener: (value: boolean) => void) => {
    listeners.add(listener);
    listener(latest);
    return () => {
      listeners.delete(listener);
    };
  };
}
