import { manageAppPreferences } from '../app-settings/preferences.js';
import { setWindowUserPromptReader } from './userPromptWindowRead.js';

export function installWindowUserPromptReader(): void {
  setWindowUserPromptReader(async () => {
    const prefs = await manageAppPreferences('user-prompt');
    return typeof prefs.userPrompt === 'string' ? prefs.userPrompt : undefined;
  });
}
