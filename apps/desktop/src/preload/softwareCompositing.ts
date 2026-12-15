import { ipcRenderer } from 'electron';
import { SOFTWARE_COMPOSITING_CHANGED } from '../shared/windowBackdrop';

export function createSoftwareCompositingSubscription() {
  let current: boolean | undefined;
  const listeners = new Set<(software: boolean) => void>();
  ipcRenderer.on(SOFTWARE_COMPOSITING_CHANGED, (_event, software: unknown) => {
    if (typeof software !== 'boolean' || software === current) return;
    current = software;
    listeners.forEach(listener => listener(software));
  });
  return (listener: (software: boolean) => void) => {
    listeners.add(listener);
    if (current !== undefined) listener(current);
    return () => { listeners.delete(listener); };
  };
}
