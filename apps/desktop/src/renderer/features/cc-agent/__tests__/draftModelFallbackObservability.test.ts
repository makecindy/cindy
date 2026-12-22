// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

import {
  buildRecoveredRemoteAlternateLogFields,
  forgetRemoteAlternateDraftModel,
  resolveDraftModelRouteProvenanceForSavedDraft,
  setAlternateDraftModel,
  shouldReleaseRemoteAlternateForRecoveredDefault,
  useAlternateDraftModel,
  type AlternateDraftModel,
} from '../alternateDraftModel';
import { NEW_MAKER_DRAFT_KEY } from '../newMakerDraftKeys';
import { savedDraftModelIssue } from '../newMakerDraftModelPrefs';

function makeProvider(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'provider-p1',
    name: 'Provider P1',
    source: 'builtin',
    connected: true,
    suspended: false,
    agents: ['pi'],
    routing: { pi: {} },
    models: {
      pi: [{ id: 'model-m1', name: 'Model M1', defaultEnabled: true }],
      'claude-code': [],
      codex: [],
    },
    ...overrides,
  } as unknown as ProviderView;
}

const remoteAlternate: AlternateDraftModel = {
  ownerGeneration: 12,
  pageKey: 'draft-page',
  vendor: 'pi',
  prefs: { model: 'model-m2', providerId: 'provider-p2', effort: 'high' },
  fast: false,
  favoriteUid: null,
  agentDevice: { deviceId: 'computer-b', name: 'Computer B' },
};

describe('draft fallback recovery lifecycle and route provenance', () => {
  beforeEach(() => {
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, null, true, { forgetRemote: true });
    forgetRemoteAlternateDraftModel(NEW_MAKER_DRAFT_KEY, true);
  });

  afterEach(() => {
    cleanup();
    setAlternateDraftModel(NEW_MAKER_DRAFT_KEY, null, true, { forgetRemote: true });
  });

  it('never yanks an explicit current-draft remote alternate mid-composition, but releases an inherited one once local default recovers', () => {
    const firstDraft = renderHook(() => useAlternateDraftModel(NEW_MAKER_DRAFT_KEY, 12, true));
    expect(firstDraft.result.current[0]).toBeNull();
    expect(firstDraft.result.current[4]).toBe(false);

    act(() => {
      firstDraft.result.current[1](remoteAlternate);
    });
    expect(firstDraft.result.current[0]).toEqual(remoteAlternate);
    expect(firstDraft.result.current[4]).toBe(false);

    const recoveredProvider = makeProvider({ suspended: false });
    const issueAfterRecovery = savedDraftModelIssue({
      agent: 'pi',
      engineAvailable: true,
      enginesLoaded: true,
      enginesLoading: false,
      model: 'model-m1',
      providerId: 'provider-p1',
      providers: [recoveredProvider],
      providersLoading: false,
      providersLoadFailed: false,
    });
    expect(issueAfterRecovery).toBeNull();
    expect(
      shouldReleaseRemoteAlternateForRecoveredDefault({
        hasRemoteAlternate: Boolean(firstDraft.result.current[0]?.agentDevice),
        inheritedRemoteAlternate: firstDraft.result.current[4],
        isLocalTaskTarget: true,
        canCheckSavedLocalDefault: true,
        savedDefaultIssue: issueAfterRecovery,
        localEnginesLoaded: true,
        localProvidersLoading: false,
        localProvidersLoadFailed: false,
      }),
    ).toBe(false);

    act(() => {
      firstDraft.result.current[1](null);
    });
    firstDraft.unmount();

    const secondDraft = renderHook(() => useAlternateDraftModel(NEW_MAKER_DRAFT_KEY, 12, true));
    const inheritedAlternate = secondDraft.result.current[0];
    const inheritedFlag = secondDraft.result.current[4];
    expect(inheritedAlternate).toEqual(remoteAlternate);
    expect(inheritedFlag).toBe(true);

    const suspendedProvider = makeProvider({ suspended: true });
    const issueWhileSuspended = savedDraftModelIssue({
      agent: 'pi',
      engineAvailable: true,
      enginesLoaded: true,
      enginesLoading: false,
      model: 'model-m1',
      providerId: 'provider-p1',
      providers: [suspendedProvider],
      providersLoading: false,
      providersLoadFailed: false,
    });
    expect(issueWhileSuspended).toBe('source');
    expect(
      shouldReleaseRemoteAlternateForRecoveredDefault({
        hasRemoteAlternate: Boolean(inheritedAlternate?.agentDevice),
        inheritedRemoteAlternate: inheritedFlag,
        isLocalTaskTarget: true,
        canCheckSavedLocalDefault: true,
        savedDefaultIssue: issueWhileSuspended,
        localEnginesLoaded: true,
        localProvidersLoading: false,
        localProvidersLoadFailed: false,
      }),
    ).toBe(false);

    expect(
      shouldReleaseRemoteAlternateForRecoveredDefault({
        hasRemoteAlternate: Boolean(inheritedAlternate?.agentDevice),
        inheritedRemoteAlternate: inheritedFlag,
        isLocalTaskTarget: true,
        canCheckSavedLocalDefault: true,
        savedDefaultIssue: issueAfterRecovery,
        localEnginesLoaded: true,
        localProvidersLoading: false,
        localProvidersLoadFailed: false,
      }),
    ).toBe(true);

    expect(
      buildRecoveredRemoteAlternateLogFields({
        savedVendor: 'pi',
        savedModel: 'model-m1',
        savedProviderId: 'provider-p1',
        releasedAlternate: inheritedAlternate!,
        inheritedRemoteAlternate: inheritedFlag,
      }),
    ).toEqual({
      savedVendor: 'pi',
      savedModel: 'model-m1',
      savedProviderId: 'provider-p1',
      releasedVendor: 'pi',
      releasedModel: 'model-m2',
      releasedProviderId: 'provider-p2',
      releasedAgentDeviceId: 'computer-b',
      inheritedRemoteAlternate: true,
    });

    act(() => {
      secondDraft.result.current[1](null, { forgetRemote: true });
    });
    expect(secondDraft.result.current[0]).toBeNull();
    expect(secondDraft.result.current[4]).toBe(false);
    secondDraft.unmount();

    const thirdDraft = renderHook(() => useAlternateDraftModel(NEW_MAKER_DRAFT_KEY, 12, true));
    expect(thirdDraft.result.current[0]).toBeNull();
    expect(thirdDraft.result.current[4]).toBe(false);
  });

  it('distinguishes genuine default substitutions from an explicitly saved remoteModelChoice', () => {
    const substitutedByRemoteAlternate = resolveDraftModelRouteProvenanceForSavedDraft({
      savedDraft: { vendor: 'pi', agentDeviceId: null },
      savedDraftPrefs: { model: 'model-m1', providerId: 'provider-p1' },
      localAlternate: remoteAlternate,
      effectiveVendor: 'pi',
      effectiveModel: 'model-m2',
      effectiveProviderId: 'provider-p2',
      effectiveAgentDeviceId: 'computer-b',
      inheritedRemoteAlternate: true,
      hasActiveModelGroup: false,
      hasActivePluginModel: false,
      hasActivePluginEngine: false,
      hasActiveRestoredWorkdir: false,
      usedDeviceCatalogCalibration: true,
    });
    expect(substitutedByRemoteAlternate).toEqual({
      routeSource: 'alternate',
      savedVendor: 'pi',
      savedModel: 'model-m1',
      savedProviderId: 'provider-p1',
      effectiveVendor: 'pi',
      effectiveModel: 'model-m2',
      effectiveProviderId: 'provider-p2',
      agentDeviceId: 'computer-b',
      inheritedRemoteAlternate: true,
      deviceCatalogCalibrated: true,
      defaultRouteSubstituted: true,
    });

    const explicitSavedRemoteChoice = resolveDraftModelRouteProvenanceForSavedDraft({
      savedDraft: {
        vendor: 'pi',
        agentDeviceId: 'computer-b',
        remoteModelChoice: {
          deviceId: 'computer-b',
          vendor: 'pi',
          model: 'model-m2',
          providerId: 'provider-p2',
          effort: 'high',
          fastMode: false,
        },
      },
      savedDraftPrefs: { model: 'model-m1', providerId: 'provider-p1' },
      localAlternate: null,
      effectiveVendor: 'pi',
      effectiveModel: 'model-m2',
      effectiveProviderId: 'provider-p2',
      effectiveAgentDeviceId: 'computer-b',
      inheritedRemoteAlternate: false,
      hasActiveModelGroup: false,
      hasActivePluginModel: false,
      hasActivePluginEngine: false,
      hasActiveRestoredWorkdir: false,
      usedDeviceCatalogCalibration: true,
    });
    expect(explicitSavedRemoteChoice).toMatchObject({
      routeSource: 'saved-default',
      savedModel: 'model-m2',
      savedProviderId: 'provider-p2',
      effectiveModel: 'model-m2',
      effectiveProviderId: 'provider-p2',
      defaultRouteSubstituted: false,
    });

    const calibratedAwayFromRemoteChoice = resolveDraftModelRouteProvenanceForSavedDraft({
      savedDraft: {
        vendor: 'pi',
        agentDeviceId: 'computer-b',
        remoteModelChoice: {
          deviceId: 'computer-b',
          vendor: 'pi',
          model: 'model-m1',
          providerId: 'provider-p1',
          effort: 'high',
          fastMode: false,
        },
      },
      savedDraftPrefs: { model: 'model-m1', providerId: 'provider-p1' },
      localAlternate: null,
      effectiveVendor: 'pi',
      effectiveModel: 'model-m2',
      effectiveProviderId: 'provider-p2',
      effectiveAgentDeviceId: 'computer-b',
      inheritedRemoteAlternate: false,
      hasActiveModelGroup: false,
      hasActivePluginModel: false,
      hasActivePluginEngine: false,
      hasActiveRestoredWorkdir: false,
      usedDeviceCatalogCalibration: true,
    });
    expect(calibratedAwayFromRemoteChoice).toMatchObject({
      routeSource: 'calibrated',
      savedModel: 'model-m1',
      effectiveModel: 'model-m2',
      deviceCatalogCalibrated: true,
      defaultRouteSubstituted: true,
    });
  });
});
