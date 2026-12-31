import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { parseRemoteWorkerDefault, type OrcaRemoteWorkerDefault } from '@cindy/maker-shared/orca-team';
import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { findPluginEngineForDisplay, isSamePluginEngineChoice, resolvePluginEngineEffort } from '@/lib/pluginEngineSelection';
import { isPluginEngineEffort } from '../../../shared/pluginEngines';
import { collaborationSettings } from './CollaborationSection.settings-search';
import { useSettingsPluginEngines } from './useSettingsPluginEngines';

type PickerSource = { agent: string; model: string; providerId: string; deviceId?: string };

function readSource(key: string | null): PickerSource | undefined {
  if (!key) return;
  try {
    const source = JSON.parse(window.localStorage.getItem(key) ?? 'null');
    if (typeof source?.agent === 'string' && typeof source.model === 'string' &&
        typeof source.providerId === 'string' && (source.deviceId === undefined || typeof source.deviceId === 'string')) {
      return source;
    }
  } catch {}
}

function writeSource(key: string | null, source?: PickerSource) {
  if (!key) return;
  try {
    if (source) window.localStorage.setItem(key, JSON.stringify(source));
    else window.localStorage.removeItem(key);
  } catch {}
}

function matchingSource(value: OrcaRemoteWorkerDefault | undefined, source?: PickerSource) {
  if (!value || source?.agent !== value.agent || source.model !== value.model) return;
  if (value.agent === 'acp' && value.providerId !== source.providerId) return;
  return source;
}

export function RemoteWorkerModelField({ value: saved, onChange }: {
  value?: OrcaRemoteWorkerDefault;
  onChange: (value: OrcaRemoteWorkerDefault | null) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const owner = getDataOwnerGeneration();
  const key = owner.dataOwnerId ? `cindy:remoteWorkerPickerSource:v1:${owner.dataOwnerId}` : null;
  const [lastSource, setLastSource] = useState(() => readSource(key));
  const [pending, setPending] = useState<{ choice: OrcaRemoteWorkerDefault | null; source?: PickerSource } | null>(null);
  const value = pending ? pending.choice : saved;
  const source = pending ? pending.source : matchingSource(saved, lastSource);
  const builtinDeviceId = value?.agent === 'acp' ? null : source?.deviceId ?? null;
  const agent = value && value.agent !== 'acp' ? value.agent : 'codex';
  const agents = useModelPickerAgents(agent, builtinDeviceId);
  const { devices } = useModelRouteDevices({ controlledDeviceId: null, leadAgentDeviceId: builtinDeviceId });
  const plugins = useSettingsPluginEngines(value?.agent === 'acp' ? source?.deviceId : null);
  const matches = value?.agent === 'acp' && !source ? plugins.engines.filter(engine =>
    engine.providerId === value.providerId && engine.models.some(model => model.id === value.model)) : [];
  const pluginDeviceId = source?.deviceId ?? (matches.length === 1 ? matches[0].deviceId : undefined);
  const plugin = value?.agent === 'acp' ? {
    providerId: value.providerId,
    modelId: value.model,
    ...(pluginDeviceId ? { deviceId: pluginDeviceId } : {}),
    ...(isPluginEngineEffort(value.effort) ? { effort: value.effort } : {}),
  } : null;
  const save = async (choice: OrcaRemoteWorkerDefault | null, origin?: PickerSource) => {
    setPending({ choice, source: origin });
    try {
      if (!await onChange(choice) || !isDataOwnerGenerationCurrent(owner)) return false;
      setLastSource(origin);
      writeSource(key, origin);
      return true;
    } finally {
      setPending(null);
    }
  };
  const select = (kind: OrcaRemoteWorkerDefault['agent'] | 'cc', model: string, effort?: string | null,
    providerId?: string | null, deviceId?: string | null) => {
    const choice = parseRemoteWorkerDefault({
      agent: kind === 'cc' ? 'claude-code' : kind,
      model,
      ...(effort ? { effort } : {}),
      ...(kind === 'acp' ? { providerId } : {}),
    });
    if (!choice) return false;
    return save(choice, providerId ? { agent: choice.agent, model, providerId, ...(deviceId ? { deviceId } : {}) } : undefined);
  };
  return (
    <ModelSelector
      purpose="remote-worker-default"
      data-setting-id={collaborationSettings.remoteWorkerModel.id}
      ariaContext={t(collaborationSettings.remoteWorkerModel.titleKey)}
      triggerVariant="field"
      switching={!!pending}
      fastModeConfigurable={false}
      unifiedAgents={agents}
      vendorKey={agent === 'claude-code' ? 'cc' : agent}
      deviceId={builtinDeviceId ?? undefined}
      currentProviderId={plugin ? null : source?.providerId}
      remoteAgent={devices && { devices, selectedDeviceId: builtinDeviceId }}
      resolvedTriggerSource={plugin && !findPluginEngineForDisplay(plugins.engines, plugin)
        ? { modelName: plugin.modelId } : undefined}
      modelId={value?.model ?? ''}
      effort={value?.effort ?? ''}
      fallbackOption={{
        active: !value,
        label: t('newChat.modelSelector.follow.automatic'),
        onSelect: () => save(null),
      }}
      onUnifiedSelect={({ engine, modelId, effort, providerId, agentDevice }) =>
        select(engine, modelId, effort, providerId, agentDevice?.deviceId)}
      onModelChange={model => select(agent, model, null, source?.providerId, builtinDeviceId)}
      onEffortChange={effort => value
        ? select(value.agent, value.model, effort, value.providerId ?? source?.providerId, plugin?.deviceId ?? builtinDeviceId)
        : false}
      onProviderChange={(providerId, model, effort) => select(agent, model ?? value?.model ?? '', effort, providerId, builtinDeviceId)}
      unknownModelLabel={id => id}
      pluginEngines={plugins.hasSources || value?.agent === 'acp' ? {
        engines: plugins.engines,
        readCatalogue: plugins.readCatalogue,
        active: plugin,
        onSelect: choice => {
          const previous = plugin?.modelId === choice.modelId && isSamePluginEngineChoice(plugin, choice)
            ? plugin.effort : undefined;
          const effort = choice.effort ?? previous ?? resolvePluginEngineEffort(
            findPluginEngineForDisplay(plugins.engines, choice), choice.modelId, undefined);
          return select('acp', choice.modelId, effort, choice.providerId, choice.deviceId);
        },
      } : undefined}
    />
  );
}
