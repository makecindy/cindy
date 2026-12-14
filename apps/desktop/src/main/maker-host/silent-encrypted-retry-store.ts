import { app } from 'electron';
import { createSilentEncryptedRetryStore } from './silentEncryptedRetryCore.js';
export type { SilentEncryptedRetrySettings } from './silentEncryptedRetryCore.js';
export const { readSilentEncryptedRetrySettings, readSilentEncryptedRetrySettingsState, writeSilentEncryptedRetryEnabled, resetSilentEncryptedRetrySettings, silentEncryptedRetryPortableSettings, inspectSilentEncryptedRetrySettings, getSilentEncryptedRetrySettingsStore } = createSilentEncryptedRetryStore({ getUserDataDir: () => app.getPath('userData') });
