import type { NewTaskPluginEngineSelection, PluginEngineView } from '../../shared/pluginEngines.js';
import type { listPluginEngineViewsForAdmission } from '../maker-ipc/pluginEnginesIpc.js';
import type { PluginEngineMatcher } from './types.js';

export async function listImportPluginEngineViews(
  list: typeof listPluginEngineViewsForAdmission,
  preferred: PluginEngineMatcher | undefined,
  selected: NewTaskPluginEngineSelection | undefined,
) {
  const local = selected?.deviceId ? undefined : selected;
  if (!preferred) return local?.providerId ? list(local.providerId, local.modelId) : [];
  return list({
    selection: local ? [{ providerId: local.providerId, model: local.modelId }] : [],
    includeCatalog: view => !!view.accounts && !view.boundByokModels && view.defaultModelAllowed === false && !view.models.length
      && !view.suspended && view.availability.state !== 'unavailable' && preferred(view),
  });
}
