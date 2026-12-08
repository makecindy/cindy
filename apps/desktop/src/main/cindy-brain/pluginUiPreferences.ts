import { ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import type { GhostUiPromptSummary } from './ghostRuntimeQueriesCore.js';

export const GHOST_UI_PROMPTS_CHANGED = 'ghosts:ui-prompts-changed';
const MAX_DECLINE_GROWTH_BYTES = 64 * 1024;

export function createPluginUiPromptPreferences(filePath: () => string) {
  const store = createOverrideSettingsFile<Record<string, string>>({
    filePath,
    defaults: {},
    normalize: (raw) =>
      Object.fromEntries(
        Object.entries(raw && typeof raw === 'object' ? raw : {}).filter(
          ([key, value]) => key !== '__proto__' && typeof value === 'string',
        ),
      ),
    log: desktopMakerLogger.child('plugin-ui-prompts'),
    label: 'plugin-ui-prompts',
    preserveUnreadableFile: true,
  });
  const deferred = new Set<string>();
  const key = (id: string, version: string) => JSON.stringify([filePath(), id, version]);
  const isDeferred = (id: string, version: string) => deferred.has(key(id, version));
  const readDeclined = () => {
    store.invalidateIfChanged();
    return store.read();
  };
  return {
    isDeferred,
    isDeclined: (id: string, version: string) => readDeclined()[id] === version,
    readDeclined,
    defer(id: string, version: string): void {
      deferred.add(key(id, version));
    },
    async decline(id: string, version: string, assertCurrent?: () => void): Promise<void> {
      await store.commitAtomic({ set: { [id]: version } }, { assertCurrent, maxGrowthBytes: MAX_DECLINE_GROWTH_BYTES });
    },
    filterDeferred(prompts: readonly GhostUiPromptSummary[]): GhostUiPromptSummary[] {
      return prompts.filter(({ id, version }) => !isDeferred(id, version));
    },
  };
}

const preferences = createPluginUiPromptPreferences(() => ownerScopedUserDataPath('plugin-ui-prompts.json'));
export const {
  isDeclined: pluginUiPromptDeclined,
  readDeclined: readDeclinedPluginUiPrompts,
  defer: deferPluginUiPrompt,
  decline: declinePluginUiPrompt,
  filterDeferred: filterDeferredPluginUiPrompts,
} = preferences;

export function pluginUiPromptSuppressed(id: string, version: string): boolean {
  return preferences.isDeferred(id, version) || pluginUiPromptDeclined(id, version);
}
