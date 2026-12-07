import { globalShortcut } from 'electron';
import { comboToElectronAccelerator, type AppShortcutId } from '../../shared/appShortcuts.js';
import { createLogger } from '../logger.js';
import {
  getAppShortcutStore,
  isAppShortcutRecordingActive,
  setGlobalShortcutRegistrationFailures,
  subscribeAppShortcutRecording,
} from './index.js';

const log = createLogger('app-shortcuts');

export function registerGlobalAppShortcuts(
  handlers: { showMainWindow: () => void; captureRegion: () => void },
): () => void {
  if (process.env.XDT_DISABLE_GLOBAL_SHORTCUTS === '1') return () => {};
  const actions = [
    ['show-main-window', handlers.showMainWindow],
    ['region-screenshot', handlers.captureRegion],
  ] as const;
  const store = getAppShortcutStore();
  const registered = new Map<AppShortcutId, string>();

  function sync(): void {
    const desired = new Map<AppShortcutId, string>();
    const recording = isAppShortcutRecordingActive();
    if (!recording) {
      for (const [id] of actions) {
        const combo = store.getEffectiveCombos(id)[0];
        const accelerator = combo && comboToElectronAccelerator(combo, process.platform);
        if (accelerator) desired.set(id, accelerator);
      }
    }
    // Release both old keys before attempting a swap from one settings snapshot.
    for (const [id, accelerator] of registered) {
      if (desired.get(id) === accelerator) continue;
      globalShortcut.unregister(accelerator);
      registered.delete(id);
    }
    if (recording) return; // Keep the last conflict report while the recorder owns the keys.

    const failures: AppShortcutId[] = [];
    for (const [id, perform] of actions) {
      const accelerator = desired.get(id);
      if (!accelerator || registered.has(id)) continue;
      try {
        if (globalShortcut.register(accelerator, perform)) {
          registered.set(id, accelerator);
          continue;
        }
        log.warn('global shortcut is unavailable', { id, accelerator });
      } catch (error) {
        log.warn('global shortcut registration threw', { id, accelerator, error });
      }
      failures.push(id);
    }
    setGlobalShortcutRegistrationFailures(failures);
  }

  const unsubscribeStore = store.subscribe(sync);
  const unsubscribeRecording = subscribeAppShortcutRecording(sync);
  sync();
  return () => {
    unsubscribeStore();
    unsubscribeRecording();
    for (const accelerator of registered.values()) globalShortcut.unregister(accelerator);
    registered.clear();
  };
}
