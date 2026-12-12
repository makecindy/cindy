import { globalShortcut } from 'electron';
import { comboToElectronAccelerator, voiceInputShortcutToAppShortcutCombo } from '../../shared/appShortcuts';
import {
  getAppShortcutStore,
  isAppShortcutRecordingActive,
  setGlobalShortcutRegistrationFailures,
  subscribeAppShortcutRecording,
} from '../app-shortcuts';
import { createLogger } from '../logger';
import { onAppSessionCommitted } from '../appSessionState';
import { getPendingVoiceShortcutCandidate, onVoiceShortcutRegistrationChanged } from '../voice-input/shortcutRegistrationEvents';
import { voiceInputDataStore } from '../voice-input/VoiceInputDataStore';
import {
  isSystemLockShortcutHeld,
  subscribeSystemLockShortcutHold,
  SYSTEM_LOCK_ACCELERATOR,
} from './systemLockShortcut';

const log = createLogger('remote-desktop:away-shortcut');
const ID = 'away-guard';

type TakeRegistration = (accelerator: string, onPress: () => void) => (() => void) | undefined;
let takeRegistration: TakeRegistration | undefined;

// Transfer the live Electron callback without releasing the OS key between owners.
export function takeAwayGuardShortcut(accelerator: string, onPress: () => void) {
  return takeRegistration?.(accelerator, onPress);
}

export interface AwayGuardShortcut {
  sync(): void;
  stop(): void;
}

export function installAwayGuardShortcut(
  enabled: () => boolean,
  activate: () => Promise<void>,
): AwayGuardShortcut {
  if (process.env.XDT_DISABLE_GLOBAL_SHORTCUTS === '1') return { sync: () => {}, stop: () => {} };
  const store = getAppShortcutStore();
  let stopped = false;
  let registered: { accelerator: string; onPress: () => void } | null = null;
  let starting = false;
  let generation = 0;
  const report = (failed: boolean) =>
    setGlobalShortcutRegistrationFailures(failed ? [ID] : [], ID);
  const activateOnce = () => {
    if (starting) return;
    starting = true;
    void activate()
      .catch((error) => log.warn('manual away cover failed', error))
      .finally(() => { starting = false; });
  };
  const sync = (deferRegistration = false) => {
    const current = ++generation;
    const pending = getPendingVoiceShortcutCandidate();
    const voiceShortcut = pending === undefined ? voiceInputDataStore.getSettings().shortcut : pending;
    const voiceCombo = voiceShortcut ? voiceInputShortcutToAppShortcutCombo(voiceShortcut) : null;
    const combo = store.getEffectiveMap(voiceCombo ? [voiceCombo] : []).get(ID)?.[0];
    const recording = isAppShortcutRecordingActive();
    const accelerator = !recording && combo && enabled() ? comboToElectronAccelerator(combo, process.platform) : null;
    const suspended =
      process.platform === 'darwin' &&
      accelerator === SYSTEM_LOCK_ACCELERATOR &&
      isSystemLockShortcutHeld();
    const desired = suspended ? null : accelerator;
    if (desired === registered?.accelerator) return;
    if (registered) globalShortcut.unregister(registered.accelerator);
    registered = null;
    if (recording || suspended) return;
    if (!desired) return report(false);
    const register = () => {
      if (current !== generation) return;
      try {
        const binding = { accelerator: desired, onPress: activateOnce };
        if (globalShortcut.register(desired, () => binding.onPress())) registered = binding;
      } catch (error) {
        log.warn('away shortcut registration failed', error);
      }
      report(registered === null);
    };
    if (deferRegistration) queueMicrotask(register);
    else register();
  };
  const take: TakeRegistration = (accelerator, onPress) => {
    if (registered?.accelerator !== accelerator) return;
    const binding = registered;
    registered = null;
    binding.onPress = onPress;
    return () => {
      if (stopped) {
        globalShortcut.unregister(accelerator);
        return;
      }
      binding.onPress = activateOnce;
      registered = binding;
      sync();
    };
  };
  takeRegistration = take;
  const changed = () => sync(true);
  const unsubscribe = store.subscribe(changed);
  const unsubscribeRecording = subscribeAppShortcutRecording(changed);
  const unsubscribeVoice = voiceInputDataStore.subscribeShortcut(changed);
  const unsubscribeOwner = onAppSessionCommitted(changed);
  const unsubscribeVoiceRegistration = onVoiceShortcutRegistrationChanged(changed);
  const unsubscribeHold = subscribeSystemLockShortcutHold(() => {
    if (!stopped) sync();
  });
  let wasEnabled = enabled();
  sync();
  return {
    sync: () => {
      const now = enabled();
      if (now === wasEnabled) return;
      wasEnabled = now;
      sync();
    },
    stop: () => {
      stopped = true;
      if (takeRegistration === take) takeRegistration = undefined;
      generation++;
      unsubscribeHold();
      unsubscribeOwner();
      unsubscribeVoiceRegistration();
      unsubscribeVoice();
      unsubscribe();
      unsubscribeRecording();
      if (registered) globalShortcut.unregister(registered.accelerator);
      registered = null;
      report(false);
    },
  };
}
