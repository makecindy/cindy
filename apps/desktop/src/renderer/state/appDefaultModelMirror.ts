import {
  applyAppDefaultModelSelection,
  getDraftForOwnerPreferenceSync,
  getDraftPermissionPreference,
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
import type { AppDefaultModelSelection } from '../../shared/appDefaultModelSelection';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import type { Effort } from '@/lib/userPreferences.types';

/**
 * Construct the renderer -> main mirror payload for `syncNewMakerDraft`.
 *
 * Keeps `selectedRoute` strictly on the last selected local built-in route while
 * mirroring the active application default (local / remote built-in / ACP) separately
 * in `selectedAppDefaultRoute`, along with overlay state and per-device tuning memory.
 */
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
      worktreeEnabled: draft.worktreeEnabled,
    },
  };
}

/**
 * Apply an explicit app-default selection to the draft store and synchronize
 * the matching per-device or local model tuning memory (including explicit effort clears).
 */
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
