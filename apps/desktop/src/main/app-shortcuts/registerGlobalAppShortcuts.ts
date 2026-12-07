import { globalShortcut } from 'electron';
import { comboToElectronAccelerator, voiceInputShortcutToAppShortcutCombo, type AppShortcutId } from '../../shared/appShortcuts.js';
import { createLogger } from '../logger.js';
import { voiceInputDataStore } from '../voice-input/VoiceInputDataStore.js';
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
  // Indexed by accelerator so the candidate and the previous key can both
  // remain reserved until the settings file has been atomically replaced.
  const registered = new Map<string, () => void>();

  function release(accelerator: string): void {
    globalShortcut.unregister(accelerator);
    registered.delete(accelerator);
  }

  function claim(id: AppShortcutId, accelerator: string, perform: () => void): boolean {
    try {
      if (globalShortcut.register(accelerator, () => {
        if (!isAppShortcutRecordingActive()) registered.get(accelerator)?.();
      })) {
        registered.set(accelerator, perform);
        return true;
      }
      log.warn('global shortcut is unavailable', { id, accelerator });
    } catch (error) {
      log.warn('global shortcut registration threw', { id, accelerator, error });
    }
    return false;
  }

  function sync(): void {
    const desired = new Map<string, { id: AppShortcutId; perform: () => void }>();
    const failures: AppShortcutId[] = [];
    for (const [id, perform] of actions) {
      const combo = store.getEffectiveCombos(id)[0];
      const accelerator = combo && comboToElectronAccelerator(combo, process.platform);
      if (!accelerator) continue;
      if (desired.has(accelerator)) failures.push(id);
      else desired.set(accelerator, { id, perform });
    }
    // A batch can exchange two keys already owned by Cindy. Keep the OS reservations
    // and switch their callbacks only when the new settings have been published.
    for (const accelerator of registered.keys()) {
      const action = desired.get(accelerator);
      if (action) registered.set(accelerator, action.perform);
      else release(accelerator);
    }
    if (isAppShortcutRecordingActive()) return;

    for (const [accelerator, { id, perform }] of desired) {
      if (!registered.has(accelerator) && !claim(id, accelerator, perform)) failures.push(id);
    }
    setGlobalShortcutRegistrationFailures(failures);
  }

  const unsubscribeStore = store.subscribe(sync);
  const unsubscribeRecording = subscribeAppShortcutRecording((active) => {
    if (active) {
      for (const accelerator of registered.keys()) release(accelerator);
    } else {
      sync();
    }
  });
  store.setShowShortcutReservation((combo) => {
    const accelerator = comboToElectronAccelerator(combo, process.platform);
    if (!accelerator) return false;
    if (registered.has(accelerator)) return () => {};
    if (!claim('show-main-window', accelerator, handlers.showMainWindow)) return false;
    return () => release(accelerator);
  });
  let initial = true;
  const unsubscribeVoice = voiceInputDataStore.observeShortcut((shortcut) => {
    const changed = store.setVoiceShortcut(shortcut && voiceInputShortcutToAppShortcutCombo(shortcut));
    if (initial || changed) sync();
    initial = false;
  });
  return () => {
    unsubscribeStore();
    unsubscribeRecording();
    unsubscribeVoice();
    store.setVoiceShortcut(null);
    store.setShowShortcutReservation(undefined);
    for (const accelerator of registered.keys()) release(accelerator);
  };
}
