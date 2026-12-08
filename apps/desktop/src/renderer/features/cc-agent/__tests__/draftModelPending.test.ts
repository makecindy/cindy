import { describe, expect, it } from 'vitest';
import { resolveDraftModelPending, type DraftModelPendingInput } from '../draftModelPending';

function baseInput(overrides: Partial<DraftModelPendingInput> = {}): DraftModelPendingInput {
  return {
    isDeviceLinkDraft: false,
    isAgentDeviceDraft: false,
    hasDlSel: false,
    hasActivePluginEngine: false,
    hasActivePluginModel: false,
    hasActiveModelGroup: false,
    remoteDraftStatus: 'idle',
    remoteModelListStatus: 'ready',
    deviceDraftDefaultsReady: true,
    remoteEngineFollowPending: false,
    hasCapabilities: true,
    capabilitiesLoading: false,
    deviceProvidersLoading: false,
    deviceProvidersUnsupported: false,
    controlledLeadAgentPending: false,
    controlledPluginEnginePending: false,
    controlledModelGroupPending: false,
    localPluginEnginePending: false,
    localPluginModelPending: false,
    localModelGroupPending: false,
    localWorkdirRestorePending: false,
    ...overrides,
  };
}

describe('resolveDraftModelPending', () => {
  it('stays pending on a controlled computer while engine follow, defaults, capabilities, or providers are loading', () => {
    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      hasDlSel: true,
      remoteEngineFollowPending: true,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      deviceDraftDefaultsReady: false,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      hasCapabilities: false,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      capabilitiesLoading: true,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      deviceProvidersLoading: true,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      deviceProvidersLoading: true,
      deviceProvidersUnsupported: true,
    }))).toBe(false);
  });

  it('holds the pill pending for controlled plugin engines and custom model groups even when a dormant built-in dlSel exists', () => {
    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      hasDlSel: true,
      controlledPluginEnginePending: true,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      hasDlSel: true,
      hasActivePluginEngine: true,
      controlledPluginEnginePending: true,
    }))).toBe(false);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      hasDlSel: true,
      controlledModelGroupPending: true,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      hasDlSel: true,
      hasActiveModelGroup: true,
      controlledModelGroupPending: true,
    }))).toBe(false);
  });

  it('holds the pill pending while the controlled computer leads to another Agent device, unless a plugin engine or model group is active', () => {
    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      controlledLeadAgentPending: true,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      hasDlSel: true,
      controlledLeadAgentPending: true,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      hasDlSel: true,
      hasActivePluginEngine: true,
      controlledLeadAgentPending: true,
    }))).toBe(false);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      hasDlSel: true,
      hasActiveModelGroup: true,
      controlledLeadAgentPending: true,
    }))).toBe(false);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: false,
      controlledLeadAgentPending: true,
    }))).toBe(false);
  });

  it('never hangs on controlled draft or model list errors', () => {
    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      remoteDraftStatus: 'error',
      remoteEngineFollowPending: true,
      controlledLeadAgentPending: true,
      controlledPluginEnginePending: true,
      deviceDraftDefaultsReady: false,
    }))).toBe(false);

    expect(resolveDraftModelPending(baseInput({
      isDeviceLinkDraft: true,
      remoteModelListStatus: 'error',
      hasCapabilities: false,
      controlledModelGroupPending: true,
    }))).toBe(false);
  });

  it('hides dormant built-in models on local drafts while plugin engine, plugin model, model group, or workdir restore is loading', () => {
    expect(resolveDraftModelPending(baseInput())).toBe(false);

    expect(resolveDraftModelPending(baseInput({
      localWorkdirRestorePending: true,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      localPluginEnginePending: true,
    }))).toBe(true);
    expect(resolveDraftModelPending(baseInput({
      localPluginEnginePending: true,
      hasActivePluginEngine: true,
    }))).toBe(false);

    expect(resolveDraftModelPending(baseInput({
      localPluginModelPending: true,
    }))).toBe(true);
    expect(resolveDraftModelPending(baseInput({
      localPluginModelPending: true,
      hasActivePluginModel: true,
    }))).toBe(false);

    expect(resolveDraftModelPending(baseInput({
      localModelGroupPending: true,
    }))).toBe(true);
    expect(resolveDraftModelPending(baseInput({
      localModelGroupPending: true,
      hasActiveModelGroup: true,
    }))).toBe(false);
  });

  it('guards local drafts running Agent on another computer until that computer catalog resolves or errors', () => {
    expect(resolveDraftModelPending(baseInput({
      isAgentDeviceDraft: true,
      hasCapabilities: false,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isAgentDeviceDraft: true,
      deviceProvidersLoading: true,
    }))).toBe(true);

    expect(resolveDraftModelPending(baseInput({
      isAgentDeviceDraft: true,
      deviceProvidersLoading: true,
      deviceProvidersUnsupported: true,
    }))).toBe(false);

    expect(resolveDraftModelPending(baseInput({
      isAgentDeviceDraft: true,
      hasDlSel: true,
      capabilitiesLoading: true,
    }))).toBe(false);

    expect(resolveDraftModelPending(baseInput({
      isAgentDeviceDraft: true,
      hasCapabilities: false,
      remoteModelListStatus: 'error',
    }))).toBe(false);
  });
});
