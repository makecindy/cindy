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

const drafts = new Map<string, AlternateDraftModel>();
let lastRemoteAlternate: AlternateDraftModel | null = null;

export function alternateDraftModelFor(key: string, ownerGeneration: number, isLocalDraft: boolean): AlternateDraftModel | null {
  const value = drafts.get(key);
  if (value?.ownerGeneration === ownerGeneration) return value;
  return isLocalDraft && key === NEW_MAKER_DRAFT_KEY && lastRemoteAlternate?.ownerGeneration === ownerGeneration
    ? lastRemoteAlternate : null;
}
export function setAlternateDraftModel(key: string, value: AlternateDraftModel | null, isLocalDraft: boolean): void {
  if (value) {
    drafts.set(key, value);
    if (isLocalDraft && key === NEW_MAKER_DRAFT_KEY) {
      lastRemoteAlternate = value.agentDevice ? value : null;
    }
  } else {
    drafts.delete(key);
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
  const current = drafts.get(key);
  if (!current || current.ownerGeneration !== ownerGeneration) return null;
  const next: AlternateDraftModel = { ...current, modelGroup: selection };
  setAlternateDraftModel(key, next, isLocalDraft);
  return next;
}
export function useAlternateDraftModel(key: string, ownerGeneration: number, isLocalDraft: boolean) {
  const [value, setValue] = useState(() => alternateDraftModelFor(key, ownerGeneration, isLocalDraft));
  const set = useCallback((next: AlternateDraftModel | null) => {
    setAlternateDraftModel(key, next, isLocalDraft);
    setValue(next);
  }, [key, isLocalDraft]);
  const attachModelGroup = useCallback((selection: ModelGroupSelection): boolean => {
    const next = attachAlternateDraftModelGroup(key, ownerGeneration, selection, isLocalDraft);
    if (!next) return false;
    setValue(next);
    return true;
  }, [key, ownerGeneration, isLocalDraft]);
  const forget = useCallback(() => forgetRemoteAlternateDraftModel(key, isLocalDraft), [key, isLocalDraft]);
  return [value?.ownerGeneration === ownerGeneration ? value : null, set, forget, attachModelGroup] as const;
}
