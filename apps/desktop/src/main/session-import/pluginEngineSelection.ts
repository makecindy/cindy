import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import type { NewTaskPluginEngineSelection, PluginEngineView } from '../../shared/pluginEngines.js';
import type { listPluginEngineViewsForAdmission } from '../maker-ipc/pluginEnginesIpc.js';
import type { SourceAdapter } from './types.js';

type Preferred = SourceAdapter['preferredPluginEngine'];

export function matchesPreferredPluginEngine(preferred: Preferred, view: PluginEngineView): boolean {
  if (preferred === 'antigravity') return isAntigravityEngine(view);
  if (preferred !== 'deepseek') return false;
  const hay = `${view.ghostId} ${view.harnessId} ${view.providerId} ${view.name}`.toLowerCase();
  return hay.includes('deepseek') || /(?:^|[:_-])dsh(?:$|[:_-])/.test(hay);
}

export async function listImportPluginEngineViews(
  list: typeof listPluginEngineViewsForAdmission,
  preferred: Preferred,
  selected: NewTaskPluginEngineSelection | undefined,
) {
  const local = selected?.deviceId ? undefined : selected;
  if (!preferred) return local?.providerId ? list(local.providerId, local.modelId) : [];
  return list({
    selection: local ? [{ providerId: local.providerId, model: local.modelId }] : [],
    includeCatalog: view => !!view.accounts && !view.boundByokModels && view.defaultModelAllowed === false && !view.models.length
      && !view.suspended && view.availability.state !== 'unavailable' && matchesPreferredPluginEngine(preferred, view),
  });
}
