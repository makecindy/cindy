import { useSyncExternalStore } from 'react';

import type { SetupMigrationChecklistItem } from '../../../shared/setupMigration';

export interface SetupMigrationOpenOptions {
  initialDeviceId?: string;
  initialSourceName?: string;
  autoPreview?: boolean;
}

export interface SetupMigrationDialogState {
  open: boolean;
  session: number;
  initialDeviceId?: string;
  initialSourceName?: string;
  autoPreview?: boolean;
}

let state: SetupMigrationDialogState = { open: false, session: 0 };
const listeners = new Set<() => void>();

function emit(next: SetupMigrationDialogState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function openSetupMigration(options?: SetupMigrationOpenOptions): void {
  if (offerBanner?.kind === 'home-migration') clearSetupMigrationOfferBanner();
  emit({
    open: true,
    session: state.session + 1,
    ...(options?.initialDeviceId ? { initialDeviceId: options.initialDeviceId } : {}),
    ...(options?.initialSourceName ? { initialSourceName: options.initialSourceName } : {}),
    ...(options?.autoPreview ? { autoPreview: true } : {}),
  });
}

export function closeSetupMigration(): void {
  if (state.open) emit({ open: false, session: state.session });
}

export function subscribeSetupMigration(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSetupMigrationState(): SetupMigrationDialogState {
  return state;
}

export function useSetupMigrationDialog(): SetupMigrationDialogState {
  return useSyncExternalStore(subscribeSetupMigration, getSetupMigrationState);
}

const stateListeners = new Set<() => void>();

export function notifySetupMigrationStateChanged(): void {
  for (const listener of stateListeners) listener();
}

export function subscribeSetupMigrationStateChanged(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

export interface SetupMigrationWalkthroughState {
  ids: readonly string[];
  index: number;
}

let walkthrough: SetupMigrationWalkthroughState | null = null;
const walkthroughListeners = new Set<() => void>();

function emitWalkthrough(next: SetupMigrationWalkthroughState | null): void {
  walkthrough = next;
  for (const listener of walkthroughListeners) listener();
}

export function startSetupMigrationWalkthrough(ids: readonly string[]): void {
  emitWalkthrough(ids.length > 0 ? { ids: [...ids], index: 0 } : null);
}

export function advanceSetupMigrationWalkthrough(isDone: (id: string) => boolean): void {
  if (!walkthrough) return;
  let index = walkthrough.index + 1;
  while (index < walkthrough.ids.length && isDone(walkthrough.ids[index])) index += 1;
  emitWalkthrough({ ...walkthrough, index });
}

export function stopSetupMigrationWalkthrough(): void {
  emitWalkthrough(null);
}

export function getSetupMigrationWalkthrough(): SetupMigrationWalkthroughState | null {
  return walkthrough;
}

export function useSetupMigrationWalkthrough(): SetupMigrationWalkthroughState | null {
  return useSyncExternalStore(
    (listener) => {
      walkthroughListeners.add(listener);
      return () => {
        walkthroughListeners.delete(listener);
      };
    },
    getSetupMigrationWalkthrough,
  );
}

export type SetupMigrationOfferBannerState =
  | {
      kind: 'home-migration';
      ownerId: string;
      pending: boolean;
    }
  | {
      kind: 'guide';
      legacyMigrated: boolean;
    }
  | {
      kind: 'post-reload-checklist';
      sourceName: string;
      pendingCount: number;
      checklist: SetupMigrationChecklistItem[];
    };

let offerBanner: SetupMigrationOfferBannerState | null = null;
const offerBannerListeners = new Set<() => void>();

function emitOfferBanner(next: SetupMigrationOfferBannerState | null): void {
  offerBanner = next;
  for (const listener of offerBannerListeners) listener();
}

export function showSetupMigrationOfferBanner(next: SetupMigrationOfferBannerState): void {
  emitOfferBanner(next);
}

export function clearSetupMigrationOfferBanner(): void {
  if (offerBanner !== null) emitOfferBanner(null);
}

export function getSetupMigrationOfferBanner(): SetupMigrationOfferBannerState | null {
  return offerBanner;
}

export function useSetupMigrationOfferBanner(): SetupMigrationOfferBannerState | null {
  return useSyncExternalStore(
    (listener) => {
      offerBannerListeners.add(listener);
      return () => {
        offerBannerListeners.delete(listener);
      };
    },
    getSetupMigrationOfferBanner,
  );
}
