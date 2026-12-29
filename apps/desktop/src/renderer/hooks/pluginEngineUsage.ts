import { createPluginHarnessUsageReader, type GhostHarnessUsage } from '@cindy/plugin-protocol';
import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { PLUGIN_ENGINES_INVOKE, type PluginEngineUsageTask } from '../../shared/pluginEngines';

const reader = createPluginHarnessUsageReader();

function engineReadKey(engineKey: string, task?: PluginEngineUsageTask): string {
  return task ? `${engineKey}|${JSON.stringify(task)}` : engineKey;
}

export function peekPluginEngineUsage(
  owner: DataOwnerGeneration,
  deviceId: string | null,
  engineKey: string,
  task?: PluginEngineUsageTask,
): GhostHarnessUsage | null {
  return isDataOwnerGenerationCurrent(owner)
    ? reader.peek(owner, deviceId, engineReadKey(engineKey, task))
    : null;
}

export function readPluginEngineUsage(
  owner: DataOwnerGeneration,
  deviceId: string | null,
  engineKey: string,
  task?: PluginEngineUsageTask,
  options?: { force?: boolean },
) {
  return reader.read(owner, deviceId, engineReadKey(engineKey, task), () => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    return deviceId
      ? window.electronAPI.deviceLink.invoke(deviceId, PLUGIN_ENGINES_INVOKE.USAGE, task ? [engineKey, task] : [engineKey])
      : task ? window.electronAPI.maker.getPluginEngineUsage?.(engineKey, task) : window.electronAPI.maker.getPluginEngineUsage?.(engineKey);
  }, options);
}

export function invalidatePluginEngineUsage(
  owner: DataOwnerGeneration,
  deviceId?: string | null,
  engineKey?: string,
): void {
  reader.invalidate(owner, deviceId, engineKey);
}

export const retainReportingPluginEngines = reader.retainReportingEngines;
