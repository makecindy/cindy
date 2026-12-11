import { app } from 'electron';

import { readInterruptedTurnAutoResumeSettingsFrom, type InterruptedTurnAutoResumeSettings } from './interruptedTurnAutoResumeSettingsCore.js';

export type { InterruptedTurnAutoResumeSettings } from './interruptedTurnAutoResumeSettingsCore.js';

export function readInterruptedTurnAutoResumeSettings(): InterruptedTurnAutoResumeSettings {
  return readInterruptedTurnAutoResumeSettingsFrom(app.getPath('userData'));
}
