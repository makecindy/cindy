import type { ProviderView } from '@cindy/model-providers';
import {
  boundByokPluginEffort,
  matchingHostRoutedPluginHarnesses,
  resolveHostRoutedPluginHarnessModelId,
} from '@/lib/pluginEngineSelection';
import {
  isPluginEngineEffort,
  pluginEngineHostRoutedProviderId,
  type PluginEngineEffort,
} from '../../../shared/pluginEngines';
import type { HostRoutedPluginHarnessOption } from './ModelHarnessPicker';
import type { PluginEnginesPickerProps } from './PluginEnginesSection';
import type { ModelDisplayEntry, UnifiedRowConfig } from './unifiedModelSelection';
import type { EffortWriteResult } from './useEffortScrubGesture';

export function hostRoutedHarnessOptions({
  entry, config, provider, pluginEngines, deviceId, run, onPicked,
}: {
  entry: ModelDisplayEntry;
  config: Pick<UnifiedRowConfig, 'agent' | 'wireModelId' | 'effort'> | null;
  provider: ProviderView | undefined;
  pluginEngines: PluginEnginesPickerProps | undefined;
  deviceId: string | undefined;
  run: (apply: () => Promise<void | boolean>) => EffortWriteResult;
  onPicked?: (() => void) | undefined;
}): (HostRoutedPluginHarnessOption & { providerId: string })[] {
  if (!pluginEngines || (!config && !provider?.connected)) return [];
  return matchingHostRoutedPluginHarnesses(pluginEngines.engines, entry, deviceId, provider).map(engine => {
    const providerId = pluginEngineHostRoutedProviderId(engine.key, entry.providerId);
    const modelId = resolveHostRoutedPluginHarnessModelId(engine, entry, config?.agent, config?.wireModelId ?? entry.modelId);
    const active = pluginEngines.active?.providerId === providerId && pluginEngines.active.modelId === modelId &&
      (pluginEngines.active.deviceId ?? null) === (engine.deviceId ?? null);
    const byokEffort = boundByokPluginEffort(engine, provider, modelId, active ? pluginEngines.active?.effort : undefined);
    const choose = (effort: PluginEngineEffort | null, effortOnly = false) => run(async () => {
      const apply = effortOnly && active ? pluginEngines.onSelectEffort ?? pluginEngines.onSelect : pluginEngines.onSelect;
      const result = await apply({
        providerId,
        modelId,
        permissionMode: engine.defaultPermissionMode,
        ...(effort ? { effort } : {}),
        ...(engine.deviceId ? { deviceId: engine.deviceId } : {}),
      });
      if (result !== false && !effortOnly) onPicked?.();
      return result;
    });
    return {
      engine,
      providerId,
      active,
      ...(byokEffort ? { byokEffort, onSelectEffort: (effort: PluginEngineEffort) => choose(effort, true) } : {}),
      onSelect: () => {
        void choose(byokEffort ? byokEffort.effort : isPluginEngineEffort(config?.effort) ? config.effort : null);
      },
    };
  });
}
