/**
 * Pure loading-gate calculation for the New Task draft model pill (`draftModelPending`).
 *
 * Prevents dormant built-in models (e.g., an older `draft.lastByVendor[draft.vendor]` entry)
 * from flashing on screen while asynchronous model catalogs, plugin engines, model groups,
 * remote defaults, engine-follow confirmation, or workdir model restores are still resolving.
 */
export interface DraftModelPendingInput {
  isDeviceLinkDraft: boolean;
  isAgentDeviceDraft: boolean;
  hasDlSel: boolean;
  hasActivePluginEngine: boolean;
  hasActivePluginModel: boolean;
  hasActiveModelGroup: boolean;
  remoteDraftStatus: 'idle' | 'loading' | 'ready' | 'error';
  remoteModelListStatus: 'idle' | 'loading' | 'ready' | 'error';
  deviceDraftDefaultsReady: boolean;
  /** True while entering a controlled computer before its active engine is confirmed or matched. */
  remoteEngineFollowPending: boolean;
  hasCapabilities: boolean;
  capabilitiesLoading: boolean;
  deviceProvidersLoading: boolean;
  deviceProvidersUnsupported: boolean;
  /** Controlled computer selected a plugin engine whose catalogue is still loading. */
  controlledPluginEnginePending: boolean;
  /** Controlled computer selected a custom model group whose catalogue is still loading. */
  controlledModelGroupPending: boolean;
  /** Local draft remembered a plugin engine (local or cross-device) whose catalogue is still loading. */
  localPluginEnginePending: boolean;
  /** Local draft remembered a plugin model whose list is still loading. */
  localPluginModelPending: boolean;
  /** Local draft remembered a model group (local or cross-device) whose config is still loading. */
  localModelGroupPending: boolean;
  /** Local project switch is waiting for the remembered per-project model's catalog to load. */
  localWorkdirRestorePending: boolean;
}

export function shouldApplyControlledDraftMirror<Selection>(
  deviceId: string | null | undefined,
  current: { deviceId: string; selection: Selection | null; manual?: boolean } | null,
  mirrored: Selection | null | undefined,
): boolean {
  if (!deviceId || mirrored === undefined) return false;
  const sameDevice = current?.deviceId === deviceId;
  if (sameDevice && current.manual) return false;
  return (sameDevice ? current.selection : null) !== mirrored;
}

export function resolveDraftModelPending(input: DraftModelPendingInput): boolean {
  if (input.isDeviceLinkDraft) {
    if (input.remoteDraftStatus === 'error' || input.remoteModelListStatus === 'error') {
      return false;
    }
    if (!input.hasActivePluginEngine && input.controlledPluginEnginePending) {
      return true;
    }
    if (!input.hasActiveModelGroup && input.controlledModelGroupPending) {
      return true;
    }
    if (input.hasActivePluginEngine || input.hasActiveModelGroup) {
      return false;
    }
    if (input.remoteEngineFollowPending) {
      return true;
    }
    if (input.hasDlSel) {
      return false;
    }
    return (
      !input.deviceDraftDefaultsReady ||
      !input.hasCapabilities ||
      input.capabilitiesLoading ||
      (!input.deviceProvidersUnsupported && input.deviceProvidersLoading)
    );
  }

  if (input.localWorkdirRestorePending) {
    return true;
  }

  if (!input.hasActivePluginEngine && input.localPluginEnginePending) {
    return true;
  }

  if (!input.hasActivePluginModel && input.localPluginModelPending) {
    return true;
  }

  if (!input.hasActiveModelGroup && input.localModelGroupPending) {
    return true;
  }

  if (input.isAgentDeviceDraft) {
    if (input.remoteModelListStatus === 'error') {
      return false;
    }
    if (input.hasDlSel || input.hasActivePluginEngine || input.hasActiveModelGroup) {
      return false;
    }
    return (
      !input.hasCapabilities ||
      input.capabilitiesLoading ||
      (!input.deviceProvidersUnsupported && input.deviceProvidersLoading)
    );
  }

  return false;
}
