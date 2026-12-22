import {
  effectiveSourceIdForModel,
  getModel,
  type ProviderView,
} from '@cindy/model-providers';
import type { AgentCapabilities, AgentKind } from '@/hooks/useAgentCapabilities';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import { matchSupportedPermissionMode } from '@cindy/maker-shared/permission-mode';
import type { NewTaskPluginEngineSelection } from '../../../shared/pluginEngines';
import { pickCloudDraftModel } from '@/features/cloud-settings/cloudDraftCatalog';

export interface RemoteDraftDefaults {
  model?: string;
  modelChosenByUser?: boolean;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast';
  permissionMode?: string;
  providerId?: string | null;
  effortByModel?: Record<string, string>;
  fastModeByModel?: Record<string, boolean | 'ultrafast'>;
  providerModelMemory?: Record<
    string,
    { effortByModel: Record<string, string>; fastByModel: Record<string, boolean | 'ultrafast'> }
  >;
  worktreeEnabled?: boolean;
  worktreeMode?: import('@cindy/maker-shared/worktree-paths').WorktreeMode;
  selectedAgentKind?: AgentKind;
  selectedAgentDevice?: {
    deviceId: string;
    providerId: string | null;
    model: string;
    effort: string;
    fastMode: boolean | 'ultrafast';
  };
  selectedModelGroup?: { type: 'route'; id: string } | null;
  selectedPluginEngine?: NewTaskPluginEngineSelection | null;
}

export interface DeviceLinkDraftSelection {
  model: string;
  effort: Effort | null;
  fastMode: boolean | 'ultrafast';
  permissionMode?: PermissionMode;
  providerId: string | null;
}

export function shouldReseedDeviceLinkDraftDefaults(input: {
  currentSeedKey: string | null;
  nextSeedKey: string;
  capabilitiesChanged: boolean;
  defaultsChanged?: boolean;
  controllerTouched: boolean;
  remoteModelChosenByUser: boolean | undefined;
}): boolean {
  if (input.currentSeedKey !== input.nextSeedKey) return true;
  return (
    !input.controllerTouched && (input.defaultsChanged === true
      || (input.capabilitiesChanged && input.remoteModelChosenByUser === false))
  );
}

export interface DeviceLinkWorktreeEnabledFrame {
  deviceId: string | null;
  remoteDraftState: {
    status: 'idle' | 'loading' | 'ready' | 'error';
    value: Pick<RemoteDraftDefaults, 'worktreeEnabled'> | null;
  };
}

export function resolveDeviceLinkWorktreeEnabled(
  previous: DeviceLinkWorktreeEnabledFrame | null,
  current: DeviceLinkWorktreeEnabledFrame,
): boolean | null {
  const deviceChanged = !previous || previous.deviceId !== current.deviceId;
  const snapshotFromPreviousDevice =
    deviceChanged && previous?.remoteDraftState === current.remoteDraftState;
  const remotePreference =
    current.remoteDraftState.status === 'ready'
      ? current.remoteDraftState.value?.worktreeEnabled
      : undefined;
  if (!snapshotFromPreviousDevice && typeof remotePreference === 'boolean') {
    return remotePreference;
  }
  return deviceChanged ? false : null;
}

export function resolveDeviceLinkDraftDefaults(
  capabilities: AgentCapabilities,
  remoteDraft: RemoteDraftDefaults | null,
  targetModel?: string,
  agentKind?: AgentKind,
  providers?: ProviderView[],
  catalogDeviceId?: string | null,
): DeviceLinkDraftSelection {
  const models = capabilities.availableModels;
  let providerId = remoteDraft?.providerId ?? null;
  const permissionMode = pickPermissionMode(capabilities, remoteDraft?.permissionMode);

  const markedDefault = agentKind
    ? models
        .map((model, index) => ({ model, index }))
        .filter(
          ({ model }) =>
            model.defaultEnabled !== false &&
            (model.newSessionDefault?.includes(agentKind) ?? false),
        )
        .sort(
          (a, b) =>
            (a.model.sortOrder ?? Number.MAX_SAFE_INTEGER) -
              (b.model.sortOrder ?? Number.MAX_SAFE_INTEGER) || a.index - b.index,
        )[0]?.model.id
    : undefined;
  const wantedModelId =
    targetModel ??
    (remoteDraft?.modelChosenByUser === false && providerId === null
      ? (markedDefault ?? remoteDraft.model)
      : remoteDraft?.model);
  const cloudPick = pickCloudDraftModel({
    catalogDeviceId, providers, agentKind, providerId,
    wantedModel: targetModel ?? remoteDraft?.model,
    explicit: targetModel !== undefined || remoteDraft?.modelChosenByUser !== false,
  });
  if (cloudPick === null) return { model: '', effort: 'high', fastMode: false, permissionMode, providerId: null };
  if (cloudPick) providerId = cloudPick.providerId;

  if (models.length === 0 && !cloudPick) {
    return {
      model: wantedModelId ?? '',
      effort: (remoteDraft?.effort as Effort | null | undefined) ?? 'high',
      fastMode: false,
      permissionMode,
      providerId,
    };
  }

  const chosen = cloudPick?.model ?? models.find((m) => m.id === wantedModelId) ?? models[0];
  const selectedProviderId =
    agentKind && providers?.length
      ? remoteDraft?.providerId ??
        effectiveSourceIdForModel(providers, null, chosen.id, agentKind)
      : null;
  const selectedProvider = selectedProviderId
    ? providers?.find((provider) => provider.id === selectedProviderId)
    : undefined;
  const providerModel = selectedProvider && agentKind
    ? getModel(selectedProvider, chosen.id, agentKind)
    : undefined;
  const effortModel = providerModel ?? chosen;
  const globalPreset = agentKind ? remoteDraft?.providerModelMemory?.[`${agentKind}:*`] : undefined;
  const providerPreset =
    agentKind && providerId
      ? remoteDraft?.providerModelMemory?.[`${agentKind}:${providerId}`]
      : undefined;
  const isActiveModel = chosen.id === remoteDraft?.model;
  const wantedEffort = (globalPreset?.effortByModel[chosen.id] ??
    providerPreset?.effortByModel[chosen.id] ??
    (isActiveModel ? remoteDraft?.effort : remoteDraft?.effortByModel?.[chosen.id])) as
    Effort | undefined;
  const presetFast =
    globalPreset?.fastByModel[chosen.id] ?? providerPreset?.fastByModel[chosen.id];
  const wantedFast =
    presetFast ??
    (isActiveModel
      ? (remoteDraft?.fastMode ?? false)
      : (remoteDraft?.fastModeByModel?.[chosen.id] ?? false));
  const supportedEfforts = effortModel.efforts as readonly string[];

  const effort: Effort | null =
    supportedEfforts.length === 0
      ? effortModel.effortsUnknown === false
        ? null
        : wantedEffort ?? effortModel.defaultEffort ?? 'high'
      : wantedEffort && supportedEfforts.includes(wantedEffort)
        ? wantedEffort
        : (effortModel.defaultEffort ?? supportedEfforts[0] ?? wantedEffort ?? 'high');
  const fastMode = capabilities.hasFastMode && chosen.supportsFastMode && (wantedFast !== 'ultrafast' || chosen.supportsUltrafastMode === true) ? wantedFast : false;

  return { model: chosen.id, effort, fastMode, permissionMode, providerId };
}

function pickPermissionMode(
  capabilities: AgentCapabilities,
  raw: string | undefined,
): PermissionMode | undefined {
  if (!raw) return undefined;
  const matched = matchSupportedPermissionMode(
    raw,
    capabilities.permissionModes.map((p) => p.id),
  );
  return matched ? (matched as PermissionMode) : undefined;
}
