import { useEffect, useSyncExternalStore } from 'react';

export type UpdateBannerDismissReason = 'user' | 'busy';

interface DismissState {
  revealRequested: boolean;
  revealSeq: number;
  revealBoundKey: string | null;
  dismissed: boolean;
  reason: UpdateBannerDismissReason | null;
  dismissedStatus: string | null;
  dismissedVersion: string | null;
  decidedVersion: string | null;
  pinnedByUser: boolean;
}

const UNVERSIONED = '<none>';

export function updateBannerDecisionVersion(version: string | null): string {
  return version ?? UNVERSIONED;
}

const INITIAL_STATE: DismissState = {
  revealRequested: false,
  revealSeq: 0,
  revealBoundKey: null,
  dismissed: false,
  reason: null,
  dismissedStatus: null,
  dismissedVersion: null,
  decidedVersion: null,
  pinnedByUser: false,
};

let state: DismissState = { ...INITIAL_STATE };
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => fn());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return state;
}

export function getUpdateBannerDismissState(): Readonly<DismissState> {
  return state;
}

function sameBusyDefer(status: string, version: string | null): boolean {
  return (
    state.dismissed
    && state.reason === 'busy'
    && state.dismissedStatus === status
    && state.dismissedVersion === version
    && state.decidedVersion === updateBannerDecisionVersion(version)
  );
}

function downloadingVersionFromBoundKey(boundKey: string | null): string | null {
  if (!boundKey) return null;
  const first = boundKey.indexOf(':');
  const second = boundKey.indexOf(':', first + 1);
  if (first < 0 || second < 0) return null;
  if (boundKey.slice(first + 1, second) !== 'downloading') return null;
  const version = boundKey.slice(second + 1);
  return version === UNVERSIONED ? null : version;
}

export function dismissUpdateBanner(currentStatus: string, currentVersion: string | null) {
  if (state.dismissed && state.reason === 'user') return;
  state = {
    ...state,
    revealRequested: false,
    revealBoundKey: null,
    dismissed: true,
    reason: 'user',
    dismissedStatus: currentStatus,
    dismissedVersion: currentVersion,
    decidedVersion: updateBannerDecisionVersion(currentVersion),
    pinnedByUser: false,
  };
  emit();
}

export function clearUpdateBannerReveal() {
  const clearDownloadingDismiss = state.dismissed && state.dismissedStatus === 'downloading';
  if (
    !state.revealRequested
    && state.revealBoundKey === null
    && !state.pinnedByUser
    && state.decidedVersion === null
    && !clearDownloadingDismiss
  ) return;
  state = {
    ...state,
    revealRequested: false,
    revealBoundKey: null,
    pinnedByUser: false,
    decidedVersion: null,
    ...(clearDownloadingDismiss
      ? {
          dismissed: false,
          reason: null,
          dismissedStatus: null,
          dismissedVersion: null,
        }
      : {}),
  };
  emit();
}

export function invalidateUpdateBanner(status: string, version?: string | null) {
  if (status === 'idle' || status === 'error' || status === 'failed') {
    clearUpdateBannerReveal();
    return;
  }
  if (status !== 'downloading' || !version) return;
  // A fresh manual request has no target until the first download arrives.
  if (state.revealRequested && state.revealBoundKey === null) return;
  const previous = downloadingVersionFromBoundKey(state.revealBoundKey)
    ?? (state.dismissedStatus === 'downloading' ? state.dismissedVersion : state.decidedVersion);
  if (previous && previous !== UNVERSIONED && previous !== version) clearUpdateBannerReveal();
}

export function deferUpdateBannerBecauseBusy(currentStatus: string, currentVersion: string | null) {
  if (state.dismissed && state.reason === 'user') return;
  if (isUpdateBannerPinnedFor(currentVersion)) return;
  if (sameBusyDefer(currentStatus, currentVersion)) return;
  state = {
    ...state,
    dismissed: true,
    reason: 'busy',
    dismissedStatus: currentStatus,
    dismissedVersion: currentVersion,
    decidedVersion: updateBannerDecisionVersion(currentVersion),
    pinnedByUser: false,
  };
  emit();
}

export function markUpdateBannerAutoShown(currentVersion: string | null) {
  if (state.dismissed && state.reason === 'user') return;
  if (isUpdateBannerPinnedFor(currentVersion)) return;
  const decidedVersion = updateBannerDecisionVersion(currentVersion);
  if (
    !state.dismissed
    && state.reason === null
    && state.decidedVersion === decidedVersion
    && !state.pinnedByUser
  ) return;
  state = {
    ...state,
    dismissed: false,
    reason: null,
    dismissedStatus: null,
    dismissedVersion: null,
    decidedVersion,
    pinnedByUser: false,
  };
  emit();
}

export function restoreUpdateBanner(opts?: { pin?: boolean }) {
  if (!state.dismissed) return;
  const pin = opts?.pin !== false;
  state = {
    ...state,
    dismissed: false,
    reason: null,
    dismissedStatus: null,
    dismissedVersion: null,
    decidedVersion: pin
      ? (state.decidedVersion ?? updateBannerDecisionVersion(state.dismissedVersion))
      : state.decidedVersion,
    pinnedByUser: pin,
  };
  emit();
}

export function requestUpdateBannerReveal() {
  state = { ...state, revealRequested: true, revealSeq: state.revealSeq + 1, revealBoundKey: null };
  emit();
}

export function revealRequestedUpdateBanner(
  status: string,
  version: string | null,
  consume: boolean,
) {
  if (!state.revealRequested) return;
  const key = `${state.revealSeq}:${status}:${updateBannerDecisionVersion(version)}`;
  if (state.revealBoundKey === key) return;
  state = {
    ...INITIAL_STATE,
    revealSeq: state.revealSeq,
    revealRequested: !consume,
    revealBoundKey: consume ? null : key,
    decidedVersion: updateBannerDecisionVersion(version),
    pinnedByUser: true,
  };
  emit();
}

export function clearUpdateBannerAutoDecision() {
  if (state.decidedVersion === null) return;
  state = { ...state, decidedVersion: null };
  emit();
}

export function isUpdateBannerDecidedFor(currentVersion: string | null): boolean {
  return state.decidedVersion === updateBannerDecisionVersion(currentVersion);
}

export function isUpdateBannerPinnedFor(currentVersion: string | null): boolean {
  return state.pinnedByUser && isUpdateBannerDecidedFor(currentVersion);
}

export function isNewUpdateAfterDismiss(currentStatus: string, currentVersion: string | null): boolean {
  if (!state.dismissed) return false;
  if (currentStatus !== 'ready' && currentStatus !== 'superseding') return false;
  return currentStatus !== state.dismissedStatus || currentVersion !== state.dismissedVersion;
}

export function resetUpdateBannerDismissStoreForTests() {
  state = { ...INITIAL_STATE };
  emit();
}

export function useUpdateBannerDismiss(status?: string, version?: string, hydrated = true) {
  useEffect(() => {
    if (hydrated && status) invalidateUpdateBanner(status, version);
  }, [hydrated, status, version]);
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return {
    dismissed: snap.dismissed,
    revealRequested: snap.revealRequested,
    revealSeq: snap.revealSeq,
    reason: snap.reason,
    dismissedStatus: snap.dismissedStatus,
    dismissedVersion: snap.dismissedVersion,
    dismiss: dismissUpdateBanner,
    restore: restoreUpdateBanner,
    clearReveal: clearUpdateBannerReveal,
    pinnedByUser: snap.pinnedByUser,
    deferBecauseBusy: deferUpdateBannerBecauseBusy,
    markAutoShown: markUpdateBannerAutoShown,
    clearAutoDecision: clearUpdateBannerAutoDecision,
    isDecidedFor: isUpdateBannerDecidedFor,
    isPinnedFor: isUpdateBannerPinnedFor,
    isNewUpdateAfterDismiss,
  };
}
