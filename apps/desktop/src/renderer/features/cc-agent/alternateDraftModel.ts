import { useCallback, useState } from 'react';
import type { MakerVendor } from '@/lib/ccAgent.types';
import type { NewMakerDraft, VendorPrefs } from '@/state/newMakerDraft';
import type { ModelGroupSelection } from '../../../shared/modelGroups';
import { NEW_MAKER_DRAFT_KEY } from './newMakerDraftKeys';

export interface AlternateDraftModel {
  ownerGeneration: number;
  pageKey: string;
  vendor: MakerVendor;
  prefs: Pick<VendorPrefs, 'model' | 'providerId' | 'effort'>;
  fast: boolean | 'ultrafast';
  favoriteUid: string | null;
  recentScope?: 'effort-only' | 'task-only-model';
  agentDevice?: { deviceId: string; name: string } | null;
  modelGroup?: ModelGroupSelection | null;
}

export function applyAlternateDraftModel(
  savedDraft: NewMakerDraft,
  alternate: AlternateDraftModel | null,
): NewMakerDraft {
  if (!alternate) return savedDraft;
  const attachedGroup = alternate.modelGroup ?? null;
  return {
    ...savedDraft,
    vendor: alternate.vendor,
    agentDeviceId: alternate.agentDevice?.deviceId ?? null,
    agentDeviceName: alternate.agentDevice?.name ?? null,
    pluginModel: null,
    modelGroup: attachedGroup,
    sourcePinned: !attachedGroup,
    pluginEngine: null,
    lastByVendor: {
      ...savedDraft.lastByVendor,
      [alternate.vendor]: { ...savedDraft.lastByVendor[alternate.vendor], ...alternate.prefs },
    },
  };
}

export type DraftModelRouteSource =
  | 'saved-default'
  | 'calibrated'
  | 'alternate'
  | 'model-group'
  | 'plugin-model'
  | 'plugin-engine'
  | 'workdir-memory';

export interface DraftModelRouteProvenanceInput {
  savedVendor: MakerVendor;
  savedModel: string;
  savedProviderId: string | null;
  effectiveVendor: MakerVendor;
  effectiveModel: string;
  effectiveProviderId: string | null;
  effectiveAgentDeviceId: string | null;
  hasLocalAlternate: boolean;
  inheritedRemoteAlternate: boolean;
  hasActiveModelGroup: boolean;
  hasActivePluginModel: boolean;
  hasActivePluginEngine: boolean;
  hasActiveRestoredWorkdir: boolean;
  usedDeviceCatalogCalibration: boolean;
}

export interface DraftModelRouteProvenance {
  routeSource: DraftModelRouteSource;
  savedVendor: MakerVendor;
  savedModel: string;
  savedProviderId: string | null;
  effectiveVendor: MakerVendor;
  effectiveModel: string;
  effectiveProviderId: string | null;
  agentDeviceId: string | null;
  inheritedRemoteAlternate: boolean;
  deviceCatalogCalibrated: boolean;
  defaultRouteSubstituted: boolean;
}

export function buildRecoveredRemoteAlternateLogFields(args: {
  savedVendor: MakerVendor;
  savedModel: string;
  savedProviderId: string | null;
  releasedAlternate: AlternateDraftModel;
  inheritedRemoteAlternate: boolean;
}): Record<string, unknown> {
  return {
    savedVendor: args.savedVendor,
    savedModel: args.savedModel,
    savedProviderId: args.savedProviderId,
    releasedVendor: args.releasedAlternate.vendor,
    releasedModel: args.releasedAlternate.prefs.model,
    releasedProviderId: args.releasedAlternate.prefs.providerId ?? null,
    releasedAgentDeviceId: args.releasedAlternate.agentDevice?.deviceId ?? null,
    inheritedRemoteAlternate: args.inheritedRemoteAlternate,
  };
}

export function shouldReleaseRemoteAlternateForRecoveredDefault(args: {
  hasRemoteAlternate: boolean;
  inheritedRemoteAlternate: boolean;
  isLocalTaskTarget: boolean;
  canCheckSavedLocalDefault: boolean;
  savedDefaultIssue: 'loading' | 'checkFailed' | 'engine' | 'source' | 'model' | null;
  localEnginesLoaded: boolean;
  localProvidersLoading: boolean;
  localProvidersLoadFailed: boolean;
}): boolean {
  if (
    !args.hasRemoteAlternate ||
    !args.inheritedRemoteAlternate ||
    !args.isLocalTaskTarget ||
    !args.canCheckSavedLocalDefault
  ) {
    return false;
  }
  if (!args.localEnginesLoaded || args.localProvidersLoading || args.localProvidersLoadFailed) return false;
  return args.savedDefaultIssue === null;
}

export function resolveDraftModelRouteProvenance(
  input: DraftModelRouteProvenanceInput,
): DraftModelRouteProvenance {
  const tupleChanged =
    input.effectiveModel !== '' &&
    (input.effectiveVendor !== input.savedVendor ||
      input.effectiveModel !== input.savedModel ||
      (input.savedProviderId !== null && input.effectiveProviderId !== input.savedProviderId));
  let routeSource: DraftModelRouteSource;
  if (input.hasActivePluginEngine) routeSource = 'plugin-engine';
  else if (input.hasActivePluginModel) routeSource = 'plugin-model';
  else if (input.hasActiveModelGroup && !input.hasLocalAlternate) routeSource = 'model-group';
  else if (input.hasLocalAlternate) routeSource = 'alternate';
  else if (input.hasActiveRestoredWorkdir) routeSource = 'workdir-memory';
  else if (tupleChanged) {
    routeSource = 'calibrated';
  } else {
    routeSource = 'saved-default';
  }
  const defaultRouteSubstituted =
    routeSource === 'alternate'
      ? input.effectiveModel !== '' && (tupleChanged || input.effectiveAgentDeviceId !== null)
      : routeSource === 'calibrated' || (routeSource === 'workdir-memory' && tupleChanged);
  return {
    routeSource,
    savedVendor: input.savedVendor,
    savedModel: input.savedModel,
    savedProviderId: input.savedProviderId,
    effectiveVendor: input.effectiveVendor,
    effectiveModel: input.effectiveModel,
    effectiveProviderId: input.effectiveProviderId,
    agentDeviceId: input.effectiveAgentDeviceId,
    inheritedRemoteAlternate: input.hasLocalAlternate && input.inheritedRemoteAlternate,
    deviceCatalogCalibrated: input.usedDeviceCatalogCalibration,
    defaultRouteSubstituted,
  };
}

export function resolveDraftModelRouteProvenanceForSavedDraft(args: {
  savedDraft: Pick<NewMakerDraft, 'vendor' | 'agentDeviceId' | 'remoteModelChoice'>;
  savedDraftPrefs: Pick<VendorPrefs, 'model' | 'providerId'>;
  localAlternate: AlternateDraftModel | null;
  effectiveVendor: MakerVendor;
  effectiveModel: string;
  effectiveProviderId: string | null;
  effectiveAgentDeviceId: string | null;
  inheritedRemoteAlternate: boolean;
  hasActiveModelGroup: boolean;
  hasActivePluginModel: boolean;
  hasActivePluginEngine: boolean;
  hasActiveRestoredWorkdir: boolean;
  usedDeviceCatalogCalibration: boolean;
}): DraftModelRouteProvenance {
  const savedDefaultChoice =
    !args.localAlternate &&
    args.savedDraft.remoteModelChoice &&
    args.savedDraft.agentDeviceId === args.savedDraft.remoteModelChoice.deviceId
      ? args.savedDraft.remoteModelChoice
      : null;
  return resolveDraftModelRouteProvenance({
    savedVendor: savedDefaultChoice?.vendor ?? args.savedDraft.vendor,
    savedModel: savedDefaultChoice?.model ?? args.savedDraftPrefs.model,
    savedProviderId: savedDefaultChoice?.providerId ?? args.savedDraftPrefs.providerId ?? null,
    effectiveVendor: args.effectiveVendor,
    effectiveModel: args.effectiveModel,
    effectiveProviderId: args.effectiveProviderId,
    effectiveAgentDeviceId: args.effectiveAgentDeviceId,
    hasLocalAlternate: Boolean(args.localAlternate),
    inheritedRemoteAlternate: args.inheritedRemoteAlternate,
    hasActiveModelGroup: args.hasActiveModelGroup,
    hasActivePluginModel: args.hasActivePluginModel,
    hasActivePluginEngine: args.hasActivePluginEngine,
    hasActiveRestoredWorkdir: args.hasActiveRestoredWorkdir,
    usedDeviceCatalogCalibration: args.usedDeviceCatalogCalibration,
  });
}

const drafts = new Map<string, AlternateDraftModel>();
let lastRemoteAlternate: AlternateDraftModel | null = null;

export function isInheritedRemoteAlternate(
  key: string,
  ownerGeneration: number,
  isLocalDraft: boolean,
): boolean {
  const value = drafts.get(key);
  if (value?.ownerGeneration === ownerGeneration) return false;
  return (
    isLocalDraft &&
    key === NEW_MAKER_DRAFT_KEY &&
    lastRemoteAlternate?.ownerGeneration === ownerGeneration
  );
}

export function alternateDraftModelFor(key: string, ownerGeneration: number, isLocalDraft: boolean): AlternateDraftModel | null {
  const value = drafts.get(key);
  if (value?.ownerGeneration === ownerGeneration) return value;
  return isLocalDraft && key === NEW_MAKER_DRAFT_KEY && lastRemoteAlternate?.ownerGeneration === ownerGeneration
    ? lastRemoteAlternate : null;
}
export function setAlternateDraftModel(
  key: string,
  value: AlternateDraftModel | null,
  isLocalDraft: boolean,
  options?: { forgetRemote?: boolean },
): void {
  if (value) {
    drafts.set(key, value);
    if (isLocalDraft && key === NEW_MAKER_DRAFT_KEY) {
      lastRemoteAlternate = value.agentDevice ? value : null;
    }
  } else {
    drafts.delete(key);
    if (options?.forgetRemote) {
      forgetRemoteAlternateDraftModel(key, isLocalDraft);
    }
  }
}
export function forgetRemoteAlternateDraftModel(key: string, isLocalDraft: boolean): void {
  if (isLocalDraft && key === NEW_MAKER_DRAFT_KEY) lastRemoteAlternate = null;
}
export function attachAlternateDraftModelGroup(
  key: string,
  ownerGeneration: number,
  selection: ModelGroupSelection,
  isLocalDraft: boolean,
): AlternateDraftModel | null {
  const current = alternateDraftModelFor(key, ownerGeneration, isLocalDraft);
  if (!current || current.ownerGeneration !== ownerGeneration) return null;
  const next: AlternateDraftModel = { ...current, modelGroup: selection };
  setAlternateDraftModel(key, next, isLocalDraft);
  return next;
}
export function useAlternateDraftModel(key: string, ownerGeneration: number, isLocalDraft: boolean) {
  const [state, setState] = useState<{
    value: AlternateDraftModel | null;
    inherited: boolean;
  }>(() => ({
    value: alternateDraftModelFor(key, ownerGeneration, isLocalDraft),
    inherited: isInheritedRemoteAlternate(key, ownerGeneration, isLocalDraft),
  }));
  const set = useCallback(
    (next: AlternateDraftModel | null, options?: { forgetRemote?: boolean }) => {
      setAlternateDraftModel(key, next, isLocalDraft, options);
      setState({ value: next, inherited: false });
    },
    [key, isLocalDraft],
  );
  const attachModelGroup = useCallback((selection: ModelGroupSelection): boolean => {
    const next = attachAlternateDraftModelGroup(key, ownerGeneration, selection, isLocalDraft);
    if (!next) return false;
    setState({ value: next, inherited: false });
    return true;
  }, [key, ownerGeneration, isLocalDraft]);
  const forget = useCallback(() => forgetRemoteAlternateDraftModel(key, isLocalDraft), [key, isLocalDraft]);
  const active = state.value?.ownerGeneration === ownerGeneration ? state.value : null;
  return [active, set, forget, attachModelGroup, active !== null && state.inherited] as const;
}
