import { app } from 'electron';
import path from 'node:path';
import { resolveBusinessUserDataDir } from '../attachedClientDataCore.js';
import {
  createOverrideSettingsFile,
  portableOverrideSettings,
  type PortableOverrideSettings,
} from '../maker-host/override-settings-file';
import { createLogger } from '../logger';
import { throwIpcError } from '../utils/ipcValidate';
import { isScreenshotTranslationPreference, type ScreenshotTranslationPreference } from '../../shared/screenshotTranslation';

const log = createLogger('screenshot-translation');
const listeners = new Set<(preference: ScreenshotTranslationPreference) => void>();

export function onScreenshotTranslationPreferenceChanged(listener: (preference: ScreenshotTranslationPreference) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const store = createOverrideSettingsFile<{ targetLanguage: ScreenshotTranslationPreference }>({
  filePath: () => path.join(resolveBusinessUserDataDir(app.getPath('userData')), 'screenshot-translation-settings.json'),
  defaults: { targetLanguage: 'ui' },
  normalize: (raw) => {
    const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).targetLanguage : undefined;
    return { targetLanguage: isScreenshotTranslationPreference(value) ? value : 'ui' };
  },
  log,
  label: 'screenshot-translation',
  preserveUnreadableFile: true,
});

export function readScreenshotTranslationPreference(): ScreenshotTranslationPreference {
  store.invalidateIfChanged();
  return store.read().targetLanguage;
}

export async function writeScreenshotTranslationPreference(value: unknown): Promise<ScreenshotTranslationPreference> {
  if (!isScreenshotTranslationPreference(value)) throwIpcError('INVALID_PARAMS', 'Invalid translation language');
  try {
    await store.writePatchAtomic({ targetLanguage: value });
  } catch {
    log.warn('translation language preference write failed');
    throwIpcError('INTERNAL', 'Failed to save translation language');
  }
  for (const listener of listeners) {
    try { listener(value); }
    catch { log.warn('translation language listener failed'); }
  }
  return value;
}

const basePortableSettings = portableOverrideSettings(store);

export const screenshotTranslationPortableSettings: PortableOverrideSettings = {
  readCustomized: () => basePortableSettings.readCustomized(),
  async applyPatch(...args) {
    const written = await basePortableSettings.applyPatch(...args);
    if (written) {
      const value = readScreenshotTranslationPreference();
      for (const listener of listeners) {
        try { listener(value); }
        catch { log.warn('translation language listener failed'); }
      }
    }
    return written;
  },
};
