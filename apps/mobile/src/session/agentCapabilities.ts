import {
  normalizeMobileAgentCapabilities as normalizeSharedAgentCapabilities,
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
  type MobileChoiceOption,
  type MobileModelCategory,
  type MobileModelOption,
  type MobileModelSwitchConfirmation,
  type MobileSessionRuntimeOptions,
} from '@cindy/maker-shared/agent-capabilities';

export type { MobileAgentCapabilities, MobileRuntimeDraft };

export function normalizeMobileAgentCapabilities(raw: unknown): MobileAgentCapabilities | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const payload = raw as Record<string, unknown>;
  // An empty envelope is not a successful capability check. Empty, explicitly
  // supplied arrays still describe a valid response from an available engine.
  if (!Array.isArray(payload.availableModels)
    && !Array.isArray(payload.effortLevels)
    && !Array.isArray(payload.permissionModes)
    && typeof payload.hasFastMode !== 'boolean'
    && !(payload.planMode && typeof payload.planMode === 'object'
      && 'supported' in payload.planMode && typeof payload.planMode.supported === 'boolean')) return null;
  return normalizeSharedAgentCapabilities(payload);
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
