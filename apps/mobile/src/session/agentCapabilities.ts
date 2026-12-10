import {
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
