import { getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { createLogger } from '../logger.js';

import type { TaskPluginRecommendation } from '../../shared/pluginMarket.js';

const store = createOverrideSettingsFile<Record<string, true>>({
  filePath: () => ownerScopedUserDataPath('plugin-market', 'scene-recommendations.json'),
  scopeKey: () => String(getActiveAppSession().generation),
  defaults: {},
  normalize: raw => Object.fromEntries(Object.entries(raw && typeof raw === 'object' ? raw : {})
    .filter(([key, value]) => value === true && (key.startsWith('muted:') || key.startsWith('shown:')))),
  label: 'plugin-scene-recommendations',
  log: createLogger('plugin-scene-recommendations'),
  preserveUnreadableFile: true,
  maxBytes: 4 * 1024 * 1024,
  logLoadedValue: false,
  logReadErrorDetails: false,
});

const shownPrefix = (taskId: string) => `shown:${JSON.stringify(taskId)}:`;
const mutedKey = (pluginId: string) => `muted:${pluginId}`;

export function hiddenSceneRecommendationIds(taskId: string): ReadonlySet<string> {
  const prefix = shownPrefix(taskId);
  const ids = new Set<string>();
  for (const key of Object.keys(store.read())) {
    if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    else if (key.startsWith('muted:')) ids.add(key.slice('muted:'.length));
  }
  return ids;
}

/** Recheck both classes of preference under the writer lock before surfacing anything. */
export async function claimSceneRecommendations(
  taskId: string,
  recommendations: TaskPluginRecommendation[],
  assertCurrent: () => void,
): Promise<TaskPluginRecommendation[]> {
  if (!recommendations.length) return [];
  const prefix = shownPrefix(taskId);
  let shown: TaskPluginRecommendation[] = [];
  await store.commitAtomic(({ value }) => {
    shown = recommendations.filter(({ pluginId }) => !value[mutedKey(pluginId)] && !value[prefix + pluginId]);
    return { set: Object.fromEntries(shown.map(({ pluginId }) => [prefix + pluginId, true as const])) };
  }, { assertCurrent });
  return shown;
}

export async function muteSceneRecommendation(pluginId: string, assertCurrent: () => void): Promise<void> {
  await store.commitAtomic({ set: { [mutedKey(pluginId)]: true } }, { assertCurrent });
}
