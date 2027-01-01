import { getDataOwnerGeneration, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { createCustomProvider } from '@/lib/customProviders';
import type {
  SetupMigrationChecklistItem,
  SetupMigrationPlan,
  SetupMigrationProgress,
  SetupMigrationResult,
} from '../../../shared/setupMigration';
import { applyRendererItems } from './applyRendererItems';
import { applyPortableRendererPrefs, resolveRendererPrefsItem } from './rendererPrefs';

export async function previewSetup(deviceId: string, options?: { forceRefresh?: boolean }): Promise<SetupMigrationPlan> {
  const { preview } = window.electronAPI.setupMigration;
  const plan = await (options ? preview(deviceId, options) : preview(deviceId));
  return plan.rendererPrefs ? { ...plan, rendererPrefs: resolveRendererPrefsItem(plan.rendererPrefs) } : plan;
}

export async function applySelectedSetup(
  plan: SetupMigrationPlan,
  keys: string[],
  approvedPluginKeys: string[],
  onProgress: (progress: SetupMigrationProgress) => void,
  onMainSettled: () => void = () => {},
): Promise<{ results: SetupMigrationResult[]; checklist: SetupMigrationChecklistItem[]; prefsChanged: boolean }> {
  const api = window.electronAPI;
  const owner = getDataOwnerGeneration();
  const stop = api.setupMigration.onProgress((progress) => {
    if (progress.planId === plan.planId) onProgress(progress);
  });
  const response = await api.setupMigration
    .apply({ planId: plan.planId, keys, approvedPluginKeys })
    .finally(() => {
      stop();
      onMainSettled();
    });
  const handled = new Set(response.handledKeys ?? []);
  const renderer = await applyRendererItems(
    plan,
    new Set(keys.filter((key) => !handled.has(key))),
    {
      isCurrent: () => isDataOwnerIdCurrent(owner),
      createProvider: (config) => createCustomProvider(config, {}),
      createMcpServer: (config) => api.maker.createCustomMcpServer(config),
      setBuiltinTool: (id, enabled) => api.maker.plugins.setEnabled(id, enabled),
      setRemoteControl: (enabled) => api.deviceLink.setEnabled(enabled),
      setKeepAwake: (enabled) => api.deviceLink.setKeepAwake(enabled),
      applyPrefs: (values) => applyPortableRendererPrefs(values),
    },
    onProgress,
    { completed: response.results.length, total: keys.length },
  );
  return {
    results: [...response.results, ...renderer.results],
    checklist: response.checklist,
    prefsChanged: renderer.prefsChanged,
  };
}
