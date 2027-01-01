import type { OverrideSettingsCommitOptions } from '../maker-host/override-settings-file.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

interface PromptData {
  initialized: boolean;
  userPrompt: string;
  migrationState: 'provisional' | 'imported' | 'modified';
}

export function createPersonalizationStore(filePath: () => string, scopeKey: () => string) {
  const store = createOverrideSettingsFile<PromptData>({
    filePath,
    scopeKey,
    defaults: { initialized: false, userPrompt: '', migrationState: 'provisional' },
    normalize: raw => raw as PromptData,
    validateOverrides: raw => {
      if (raw.initialized !== true || typeof raw.userPrompt !== 'string') throw new Error('Invalid personalization data');
      if (raw.migrationState !== 'provisional' && raw.migrationState !== 'imported' && raw.migrationState !== 'modified') throw new Error('Invalid personalization migration state');
    },
    preserveUnreadableFile: true,
    maxBytes: 6 * 16 * 1024 * 1024 + 4096,
    logLoadedValue: false,
    logReadErrorDetails: false,
    log: { info() {}, warn() {} },
    label: 'personalization',
  });
  return {
    inspect: store.inspect,
    onChanged: store.onChanged,
    migrate: (legacy: string | null, options: OverrideSettingsCommitOptions = {}) => store.commitAtomic(
      current => {
        if (!current.value.initialized) return { set: { initialized: true, userPrompt: legacy ?? '', migrationState: legacy === null ? 'provisional' : 'imported' } };
        if (current.value.migrationState === 'provisional' && legacy !== null) return { set: { initialized: true, userPrompt: legacy, migrationState: 'imported' } };
        return {};
      }, options,
    ),
    save: (value: string, options: OverrideSettingsCommitOptions & { expectedRevision: string }) => {
      if (typeof options?.expectedRevision !== 'string' || !options.expectedRevision) throw new Error('USER_PROMPT_REVISION_REQUIRED');
      if (value.length > 8000) throw new Error('USER_PROMPT_TOO_LONG');
      return store.commitAtomic(current => {
        if (typeof options.beforePublish !== 'function' && current.value.initialized
          && current.value.userPrompt === value
          && current.value.migrationState === 'modified') return {};
        return { set: { initialized: true, userPrompt: value, migrationState: 'modified' } };
      }, options);
    },
  };
}

export async function initializePersonalization(
  store: ReturnType<typeof createPersonalizationStore>,
  readLegacy: () => Promise<string>,
  assertCurrent: () => void,
) {
  assertCurrent();
  const existing = store.inspect();
  if (existing.status !== 'ready') throw new Error('PERSONALIZATION_UNREADABLE');
  if (existing.value.initialized) return existing;
  const legacy = await readLegacy();
  assertCurrent();
  const result = await store.migrate(legacy, { assertCurrent });
  assertCurrent();
  return result;
}
