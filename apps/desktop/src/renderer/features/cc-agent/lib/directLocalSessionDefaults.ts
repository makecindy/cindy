import {
  effectiveSourceIdForModel,
  getModel,
  isModelSelectableForNewRoute,
  isSubscriptionDirectModel,
  type ProviderView,
} from '@cindy/model-providers';
import { dbToMakerAgentKind, normalizeDbAgentKind } from '../../../../shared/agentKindConversion';
import {
  calibrateDraftModel,
  resolveCalibratedDraftProviderPreference,
  resolveDraftSessionProviderId,
} from '@/lib/draftModelCalibration';
import { filterChatBridgedCodexProviders } from '@/lib/providerModels';
import { getCachedProvidersSnapshot } from '@/lib/providersSnapshotStore';
import type { AgentKind } from '@/lib/ccAgent.types';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import { isModelEnabled } from '@/state/modelVisibilityPrefs';
import {
  getDraft,
  getDraftPermissionPreference,
  getFastModeForModel,
  resolveBuiltinVendorPermissionMode,
} from '@/state/newMakerDraft';
import {
  getProviderModelEffort,
  getProviderModelFast,
} from '@/state/providerModelMemory';
import { resolveNewMakerDraftEffort } from '../newMakerDraftModelPrefs';

export interface DirectLocalSessionDefaults {
  model: string;
  providerId: string | null;
  effort: Effort | '';
  permissionMode: PermissionMode;
  fastMode: boolean | 'ultrafast';
}

export function resolveDirectLocalSessionDefaults(
  agentKind: AgentKind,
  options: {
    remoteHostId?: string | null;
    providers?: readonly ProviderView[];
  } = {},
): DirectLocalSessionDefaults {
  const vendor = normalizeDbAgentKind(agentKind);
  const makerAgent = dbToMakerAgentKind(vendor);
  const draft = getDraft();
  const prefs = draft.lastByVendor[vendor];
  const rawProviders = options.providers ?? getCachedProvidersSnapshot()?.providers ?? [];
  const isRemoteHost = Boolean(options.remoteHostId);
  const eligibleProviders = filterChatBridgedCodexProviders(
    [...rawProviders],
    makerAgent,
    isRemoteHost,
  )
    .map((provider) => {
      const models = provider.models[makerAgent] ?? [];
      const kept = models.filter(
        (model) =>
          isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }) &&
          !(isRemoteHost && isSubscriptionDirectModel(model.id)),
      );
      if (kept.length === models.length) return provider;
      return { ...provider, models: { ...provider.models, [makerAgent]: kept } };
    })
    .filter((provider) => (provider.models[makerAgent] ?? []).length > 0);

  const chosenByUser =
    draft.modelChosenByVendor[vendor] === true ||
    (!isRemoteHost && draft.vendor === vendor && draft.defaultTupleSelectionCustomized);
  const preferredProviderId = prefs.providerId ?? null;
  const calibrationProviders =
    chosenByUser || preferredProviderId
      ? eligibleProviders
      : (() => {
          const healthy = eligibleProviders.filter((provider) => !provider.modelDiscoveryFailure);
          return healthy.length > 0 ? healthy : eligibleProviders;
        })();

  const calibration = calibrateDraftModel({
    providers: calibrationProviders,
    ...(isRemoteHost ? {} : { isModelEnabled }),
    agent: makerAgent,
    model: prefs.model,
    chosenByUser,
    preferredProviderId,
    providersLoading: rawProviders.length === 0,
  });

  const model = calibration.model;
  const explicitProviderId = resolveCalibratedDraftProviderPreference(
    calibrationProviders, preferredProviderId, calibration.providerId,
  );
  const effectiveProviderId = effectiveSourceIdForModel(
    calibrationProviders,
    explicitProviderId ?? calibration.providerId,
    model,
    makerAgent,
  );
  const providerId = resolveDraftSessionProviderId({
    providers: calibrationProviders,
    agent: makerAgent,
    model,
    explicitProviderId,
    effectiveProviderId,
  });

  const resolvedProvider = effectiveProviderId
    ? calibrationProviders.find((provider) => provider.id === effectiveProviderId)
    : undefined;
  const modelDescriptor = resolvedProvider
    ? getModel(resolvedProvider, model, makerAgent)
    : undefined;
  const resolvedEffort = resolveNewMakerDraftEffort({
    currentEffort: prefs.effort,
    presetEffort: effectiveProviderId
      ? getProviderModelEffort(makerAgent, effectiveProviderId, model)
      : undefined,
    efforts: modelDescriptor?.efforts ?? [],
    defaultEffort: modelDescriptor?.defaultEffort ?? null,
    effortsUnknown: modelDescriptor ? modelDescriptor.effortsUnknown === true : true,
    preferModelDefault: !isRemoteHost && !chosenByUser && !draft.defaultTupleCustomized,
  });

  const presetFast = effectiveProviderId
    ? getProviderModelFast(makerAgent, effectiveProviderId, model)
    : undefined;
  const fastMode = presetFast !== undefined ? presetFast : getFastModeForModel(model);
  const permissionMode = resolveBuiltinVendorPermissionMode(
    vendor,
    getDraftPermissionPreference(draft),
  );

  return {
    model,
    providerId,
    effort: resolvedEffort ?? '',
    permissionMode,
    fastMode,
  };
}
