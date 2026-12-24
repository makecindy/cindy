import {
  applyAgentDeviceModelChoice,
  applyAppDefaultModelSelection,
  getDraftForOwnerPreferenceSync,
  getDraftPermissionPreference,
  getNewBotDefaultPermissionPreference,
  readAppDefaultModelRoute,
  readLocalBuiltinFallbackRoute,
  type NewMakerDraft,
} from '@/state/newMakerDraft';
import {
  setProviderModelChoice,
  setProviderModelFast,
  snapshotForSeed,
} from '@/state/providerModelMemory';
import {
  clearAgentDeviceModelEffort,
  setAgentDeviceModelEffort,
  setAgentDeviceModelFast,
  snapshotAllAgentDeviceModelMemoryForOwner,
} from '@/state/agentDeviceModelMemory';
import { sanitizeAgentDeviceId } from '../../shared/agentDeviceId';
import type { AppDefaultModelSelection } from '../../shared/appDefaultModelSelection';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import type { Effort } from '@/lib/userPreferences.types';

export function buildNewMakerDraftMirrorPayload(options: {
  ownerStamp: DataOwnerPushStamp;
  draft?: NewMakerDraft | null;
  appDefaultModelRequestId?: string;
}) {
  const draft = options.draft ?? getDraftForOwnerPreferenceSync(options.ownerStamp.dataOwnerId);
  if (!draft) return null;
  const providerModelMemory = snapshotForSeed(options.ownerStamp.dataOwnerId);
  if (!providerModelMemory) return null;
  const agentDeviceModelMemory = snapshotAllAgentDeviceModelMemoryForOwner(options.ownerStamp.dataOwnerId);
  if (!agentDeviceModelMemory) return null;
  const localSelectedRoute = readLocalBuiltinFallbackRoute(draft) ?? undefined;
  const effectiveAppDefaultRoute = readAppDefaultModelRoute(draft) ?? localSelectedRoute;
  const selectedOverlay = {
    modelGroupId: draft.modelGroup?.id ?? null,
    pluginModel: draft.pluginModel
      ? { pluginId: draft.pluginModel.pluginId, modelId: draft.pluginModel.modelId }
      : null,
  };
  return {
    draft,
    payload: {
      ...(options.appDefaultModelRequestId ? { appDefaultModelRequestId: options.appDefaultModelRequestId } : {}),
      ownerStamp: options.ownerStamp,
      selectedPluginEngine: draft.pluginEngine && draft.newChatDefaultPermissionMode
        ? { ...draft.pluginEngine, permissionMode: draft.newChatDefaultPermissionMode }
        : draft.pluginEngine ?? undefined,
      selectedModelGroup: draft.modelGroup ?? undefined,
      permissionMode: getDraftPermissionPreference(draft),
      newBotDefaultPermissionMode: getNewBotDefaultPermissionPreference(draft),
      selectedRoute: localSelectedRoute,
      selectedAppDefaultRoute: effectiveAppDefaultRoute,
      selectedOverlay,
      lastByVendor: {
        cc: {
          model: draft.lastByVendor.cc.model,
          effort: draft.lastByVendor.cc.effort,
          permissionMode: draft.newChatDefaultPermissionMode ?? draft.lastByVendor.cc.permissionMode,
          providerId: draft.lastByVendor.cc.providerId ?? null,
        },
        codex: {
          model: draft.lastByVendor.codex.model,
          effort: draft.lastByVendor.codex.effort,
          permissionMode: draft.newChatDefaultPermissionMode ?? draft.lastByVendor.codex.permissionMode,
          providerId: draft.lastByVendor.codex.providerId ?? null,
        },
        pi: {
          model: draft.lastByVendor.pi.model,
          effort: draft.lastByVendor.pi.effort,
          permissionMode: draft.newChatDefaultPermissionMode ?? draft.lastByVendor.pi.permissionMode,
          providerId: draft.lastByVendor.pi.providerId ?? null,
        },
      },
      modelChosenByVendor: {
        cc: draft.modelChosenByVendor.cc === true,
        codex: draft.modelChosenByVendor.codex === true,
        pi: draft.modelChosenByVendor.pi === true,
      },
      fastModeByModel: draft.fastModeByModel,
      effortByModel: draft.effortByModel,
      providerModelMemory,
      agentDeviceModelMemory,
      worktreeEnabled: draft.worktreePreferenceCustomized === false || draft.worktreeEnabled,
      ...(draft.worktreePreferenceCustomized === false || draft.worktreeMode === 'on-demand'
        ? { worktreeMode: 'on-demand' as const } : {}),
    },
  };
}

export function applyAppDefaultModelSelectionAndSyncMemory(selection: AppDefaultModelSelection): boolean {
  if (!applyAppDefaultModelSelection(selection)) return false;
  const route = selection.route;
  if (route.harness !== 'acp') {
    const routeAgent = route.harness === 'claude' ? 'claude-code' : route.harness;
    if (route.agentDeviceId) {
      if (route.effort) {
        setAgentDeviceModelEffort(
          route.agentDeviceId,
          routeAgent,
          route.providerId ?? '',
          route.model,
          route.effort as Effort,
        );
      } else {
        clearAgentDeviceModelEffort(
          route.agentDeviceId,
          routeAgent,
          route.providerId ?? '',
          route.model,
        );
      }
      setAgentDeviceModelFast(
        route.agentDeviceId,
        routeAgent,
        route.providerId ?? '',
        route.model,
        route.fastMode,
      );
    } else {
      setProviderModelChoice(
        routeAgent,
        route.providerId ?? '',
        route.model,
        route.effort as Effort,
      );
      setProviderModelFast(routeAgent, route.providerId ?? '', route.model, route.fastMode);
    }
  }
  return true;
}

export interface AgentDeviceModelPreference {
  agentDeviceId: unknown;
  agentDeviceName?: unknown;
  agent: 'claude-code' | 'codex' | 'pi';
  providerId: string;
  modelId: string;
  effort?: string;
  fast?: boolean | 'ultrafast';
  markModelChoice: boolean;
}

export function applyAgentDeviceModelPreference(preference: AgentDeviceModelPreference): boolean {
  const agentDeviceId = sanitizeAgentDeviceId(preference.agentDeviceId);
  const providerId = preference.providerId.trim();
  if (!agentDeviceId || !providerId || !preference.modelId) return false;
  if (preference.effort !== undefined) {
    setAgentDeviceModelEffort(agentDeviceId, preference.agent, providerId, preference.modelId, preference.effort as Effort);
  }
  if (preference.fast !== undefined) {
    setAgentDeviceModelFast(agentDeviceId, preference.agent, providerId, preference.modelId, preference.fast);
  }
  if (!preference.markModelChoice) return false;
  const agentDeviceName = typeof preference.agentDeviceName === 'string'
    ? preference.agentDeviceName.trim()
    : '';
  return applyAgentDeviceModelChoice({
    agentDeviceId,
    ...(agentDeviceName ? { agentDeviceName } : {}),
    agent: preference.agent,
    providerId,
    model: preference.modelId,
    effort: (preference.effort ?? '') as Effort,
    fastMode: preference.fast ?? false,
  });
}
