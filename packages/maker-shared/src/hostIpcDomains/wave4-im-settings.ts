import { HOOK_CONTROLS_IPC } from '../hostIpcEntries/hookControls.js';
import { WAVE4_IM_SETTINGS_IPC } from '../hostIpcEntries/wave4ImSettings.js';
import { WAVE4_IM_WINDOW_REGISTRATION_IPC } from '../hostIpcEntries/wave4ImWindowRegistration.js';

export const families = {
  'hook-controls': HOOK_CONTROLS_IPC,
  'wave4-im-settings': WAVE4_IM_SETTINGS_IPC,
  'wave4-im-window-registration': WAVE4_IM_WINDOW_REGISTRATION_IPC,
};
