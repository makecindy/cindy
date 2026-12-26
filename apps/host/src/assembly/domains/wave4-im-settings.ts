import { hookControlsFamily } from '../hook-controls.js';
import { wave4ImSettingsFamily } from '../wave4-im-settings.js';
import { wave4ImWindowRegistrationFamily } from '../wave4-im-window-registration.js';

export const families = [
  hookControlsFamily,
  wave4ImSettingsFamily,
  wave4ImWindowRegistrationFamily,
] as const;
