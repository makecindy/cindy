import { snapshotAgentDeviceModelMemory } from '@/state/agentDeviceModelMemory';
import { getDraft } from '@/state/newMakerDraft';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../../shared/agentKindConversion';

import type { DeviceLinkDraftSelection, RemoteDraftDefaults } from './deviceLinkDraftDefaults';

const memory = new Map<string, RemoteDraftDefaults>();

function key(deviceId: string, agentKind: string): string {
  return `${deviceId}:${agentKind}`;
}

export function rememberAgentDeviceSelection(
  deviceId: string,
  agentKind: string,
  selection: DeviceLinkDraftSelection,
  modelChosenByUser = true,
): void {
  memory.set(key(deviceId, agentKind), {
    model: selection.model,
    modelChosenByUser,
    effort: selection.effort,
    fastMode: selection.fastMode,
    providerId: selection.providerId,
  });
}

export function recallAgentDeviceSelection(deviceId: string, agentKind: string): RemoteDraftDefaults | null {
  const choice = getDraft().remoteModelChoice;
  const saved = choice?.deviceId === deviceId && dbToMakerAgentKind(normalizeDbAgentKind(choice.vendor)) === agentKind
    ? { model: choice.model, providerId: choice.providerId, effort: choice.effort, fastMode: choice.fastMode, modelChosenByUser: true }
    : null;
  const last = saved ?? memory.get(key(deviceId, agentKind));
  if (!last) return null;
  const providerModelMemory = snapshotAgentDeviceModelMemory(deviceId);
  return providerModelMemory ? { ...last, providerModelMemory } : last;
}

export function clearAgentDeviceSelectionMemory(): void {
  memory.clear();
}
