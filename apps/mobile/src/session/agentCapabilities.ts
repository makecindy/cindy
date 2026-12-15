import {
  normalizeMobileAgentCapabilities,
  reconcileRuntimeDraftWithCapabilities as reconcileSharedRuntimeDraft,
  type MobileAgentCapabilities,
  type MobileRuntimeDraft,
} from '@cindy/maker-shared/agent-capabilities';

export {
  MOBILE_MODEL_CATEGORY_LABEL,
  buildMobileModelSwitchConfirmation,
  buildSessionRuntimeOptions,
  categorizeMobileModel,
  isMobileHistoryCompatibleModelSwitch,
  normalizeMobileAgentCapabilities,
  type MobileChoiceOption,
  type MobileModelCategory,
  type MobileModelOption,
  type MobileModelSwitchConfirmation,
  type MobileSessionRuntimeOptions,
} from '@cindy/maker-shared/agent-capabilities';

export type { MobileAgentCapabilities, MobileRuntimeDraft };

export function hasTaskHostPickerCapabilityEvidence(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const payload = raw as Record<string, unknown>;
  const planMode = payload.planMode;
  return Array.isArray(payload.availableModels)
    || Array.isArray(payload.effortLevels)
    || Array.isArray(payload.permissionModes)
    || typeof payload.hasFastMode === 'boolean'
    || (!!planMode && typeof planMode === 'object'
      && 'supported' in planMode && typeof planMode.supported === 'boolean');
}

export function normalizeTaskHostPickerCapabilities(raw: unknown): MobileAgentCapabilities | null {
  return hasTaskHostPickerCapabilityEvidence(raw) ? normalizeMobileAgentCapabilities(raw) : null;
}

export interface MobileRuntimeReconcileOptions {
  preserveUnknownModel?: boolean;
}

export function reconcileRuntimeDraftWithCapabilities<
  T extends MobileRuntimeDraft & { providerId?: string | null },
>(
  draft: T,
  capabilities: MobileAgentCapabilities | null,
  options: MobileRuntimeReconcileOptions = {},
): T {
  const modelAvailable = capabilities?.availableModels.some((model) => model.id === draft.model);
  if (
    !capabilities
    || !draft.model
    || modelAvailable
    || options.preserveUnknownModel === true
    || capabilities.availableModels.length === 0
  ) {
    return reconcileSharedRuntimeDraft(draft, capabilities);
  }

  const fallbackDraft = {
    ...draft,
    model: '',
    ...('providerId' in draft ? { providerId: null } : {}),
  } as T;
  return reconcileSharedRuntimeDraft(fallbackDraft, capabilities);
}
