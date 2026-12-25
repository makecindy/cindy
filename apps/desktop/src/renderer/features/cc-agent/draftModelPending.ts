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
  remoteEngineFollowPending: boolean;
  hasCapabilities: boolean;
  capabilitiesLoading: boolean;
  deviceProvidersLoading: boolean;
  deviceProvidersUnsupported: boolean;
  controlledLeadAgentPending: boolean;
  controlledPluginEnginePending: boolean;
  controlledModelGroupPending: boolean;
  localPluginEnginePending: boolean;
  localPluginModelPending: boolean;
  localModelGroupPending: boolean;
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
    if (input.controlledLeadAgentPending) {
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
