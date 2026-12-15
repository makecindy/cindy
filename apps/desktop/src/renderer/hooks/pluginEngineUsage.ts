import { createPluginHarnessUsageReader } from '@cindy/plugin-protocol';
import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { PLUGIN_ENGINES_INVOKE, pluginEngineProviderId, type PluginEngineUsageTask } from '../../shared/pluginEngines';
import { SUBSCRIPTION_ACCOUNTS_CHANGED } from '../../shared/subscriptionAccounts';

const reader = createPluginHarnessUsageReader();
const usageKey = (engineKey: string, task?: PluginEngineUsageTask) => task ? `${engineKey}|${JSON.stringify(task)}` : engineKey;

export function readPluginEngineUsage(owner: DataOwnerGeneration, deviceId: string | null, engineKey: string, task?: PluginEngineUsageTask) {
  return reader.read(owner, deviceId, usageKey(engineKey, task), () => {
    if (!isDataOwnerGenerationCurrent(owner)) return;
    return deviceId
      ? window.electronAPI.deviceLink.invoke(deviceId, PLUGIN_ENGINES_INVOKE.USAGE, task ? [engineKey, task] : [engineKey])
      : task ? window.electronAPI.maker.getPluginEngineUsage?.(engineKey, task) : window.electronAPI.maker.getPluginEngineUsage?.(engineKey);
  });
}

export function onPluginEngineUsageInvalidated(
  owner: DataOwnerGeneration,
  deviceId: string | null,
  engineKey: string,
  task: PluginEngineUsageTask | undefined,
  refresh: () => void,
): (() => void) | undefined {
  const providerId = pluginEngineProviderId(engineKey.replace(/~[a-z0-9]{8}$/, ''));
  const changed = (event: unknown) => {
    const change = event as { providerId?: unknown; change?: unknown } | null;
    if (change?.providerId !== providerId || change.change || !isDataOwnerGenerationCurrent(owner)) return;
    reader.invalidate(owner, deviceId, usageKey(engineKey, task));
    refresh();
  };
  if (!deviceId) return window.electronAPI?.subscriptionAccounts?.onChanged?.(changed);
  return window.electronAPI?.deviceLink?.onRemotePush?.((push, stamp) => {
    if (push.deviceId === deviceId && push.channel === SUBSCRIPTION_ACCOUNTS_CHANGED && isDeviceLinkRemotePushCurrent(push, stamp)) {
      changed(push.payload);
    }
  });
}

export const retainReportingPluginEngines = reader.retainReportingEngines;
