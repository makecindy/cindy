import type { PluginDecisionModelPickerItem } from '../../shared/pluginModelPicker.js';
import { listEvaluationModels } from './models.js';
import { listOwnDecisionModels } from './ownModels.js';
import { listRemoteDecisionModels } from './remoteDecisions.js';

function splitDisplayLabel(name: string, fallbackGroup: string): { modelName: string; groupName: string } {
  const separator = name.indexOf(' · ');
  if (separator > 0) {
    return {
      modelName: name.slice(0, separator).trim() || name,
      groupName: name.slice(separator + 3).trim() || fallbackGroup,
    };
  }
  return { modelName: name, groupName: fallbackGroup };
}

export function listDecisionPickerLocalModels(): PluginDecisionModelPickerItem[] {
  let cindyModels: ReturnType<typeof listEvaluationModels> = [];
  try {
    cindyModels = listEvaluationModels('decisions');
  } catch {
    cindyModels = [];
  }
  let ownModels: ReturnType<typeof listOwnDecisionModels> = [];
  try {
    ownModels = listOwnDecisionModels();
  } catch {
    ownModels = [];
  }
  return [
    ...ownModels.map((item): PluginDecisionModelPickerItem => ({
      model: item.id,
      providerId: item.provider_id,
      name: item.name,
      modelName: item.modelName || splitDisplayLabel(item.name, item.provider_id).modelName,
      groupName: item.group || splitDisplayLabel(item.name, item.provider_id).groupName,
      source: 'own',
      subscription: item.subscription,
      agentKind: item.agentKind,
      ...(item.icon ? { icon: item.icon } : {}),
    })),
    ...cindyModels.map((item): PluginDecisionModelPickerItem => ({
      model: item.id,
      providerId: item.provider_id,
      name: item.name,
      modelName: item.name,
      groupName: 'Cindy AI',
      source: 'cindy',
      subscription: false,
      agentKind: 'codex',
    })),
  ];
}

export async function listDecisionPickerRemoteModels(
  onlyAgentDeviceId?: string,
): Promise<PluginDecisionModelPickerItem[]> {
  try {
    const models = await listRemoteDecisionModels(onlyAgentDeviceId);
    return models.map((item): PluginDecisionModelPickerItem => {
      const parsed = splitDisplayLabel(item.name, item.device_name || item.provider_id);
      return {
        model: item.id,
        providerId: item.provider_id,
        name: item.name,
        modelName: parsed.modelName,
        groupName: parsed.groupName,
        source: 'remote',
        subscription: item.subscription,
        agentKind: 'codex',
        agentDeviceId: item.agent_device_id,
        deviceName: item.device_name,
        shared: item.shared,
      };
    });
  } catch {
    return [];
  }
}
