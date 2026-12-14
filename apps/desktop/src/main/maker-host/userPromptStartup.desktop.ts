import { readStartupPersonalization } from '../host-settings/personalization.js';
import { setStartupUserPromptReader } from './userPromptStartup.js';

export function installStartupUserPromptReader(): void {
  setStartupUserPromptReader(() => readStartupPersonalization());
}
