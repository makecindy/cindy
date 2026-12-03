/**
 * Window-local open state of the new-computer setup dialog. Settings, the first sign-in check
 * and the checklist open the same dialog; nothing here is persisted (except a short-lived
 * sessionStorage resume token when a preference-apply page reload hands back to the guide or
 * checklist walkthrough).
 */
import { useSyncExternalStore } from 'react';

import type {
  SetupMigrationChecklistItem,
  SetupMigrationFirstRunGuide,
  SetupMigrationPreviewSummary,
  SetupMigrationSource,
} from '../../../shared/setupMigration';

export interface SetupMigrationOpenOptions {
  /** Pre-selected source device id (e.g. from the get-started guide's detected source). */
  initialDeviceId?: string;
  /** Display name of `initialDeviceId` so the reading/error state never flashes an empty name. */
  initialSourceName?: string;
  /** Skip the source picker and read/review `initialDeviceId` immediately. */
  autoPreview?: boolean;
}

export interface SetupMigrationDialogState {
  open: boolean;
  /** Bumps on every open so the dialog restarts from a clean state. */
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

/** Settings and the dialog re-read the persisted checklist after either changes it. */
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

/**
 * "Go through the list": this window walks the checklist one item at a time, opening each item's
 * Settings page. Window-local; the persisted checklist stays the source of truth for done items.
 */
export interface SetupMigrationWalkthroughState {
  /** Item ids in list order, captured when the walkthrough started. */
  ids: readonly string[];
  /** Index into `ids` of the item shown now; equals `ids.length` once the list is finished. */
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

/** Moves past the current item, skipping ids that `isDone` reports finished meanwhile. */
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

/**
 * Non-intrusive bottom offer banner used when:
 * - sign-in detection finishes while the user is already typing/working elsewhere;
 * - a previously unreachable old computer comes online on a later launch (`pending-offer`);
 * - the window just reloaded after applying interface preferences while checklist items remain.
 */
export type SetupMigrationOfferBannerState =
  | {
      kind: 'returning-offer';
      /** True when triggered from a deferred pending-offer check (dismiss persists to Main). */
      persistent: boolean;
      guide: SetupMigrationFirstRunGuide;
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

const RELOAD_RESUME_STORAGE_KEY = 'cindy.setupMigration.reloadResume.v1';
const RELOAD_RESUME_TTL_MS = 30_000;

export type SetupMigrationReloadResume =
  | {
      ownerId: string;
      savedAt: number;
      action: 'walkthrough';
      walkthroughIds: string[];
    }
  | {
      ownerId: string;
      savedAt: number;
      action: 'open-item';
      item: SetupMigrationChecklistItem;
    }
  | {
      ownerId: string;
      savedAt: number;
      action: 'guide';
      guideContext: {
        manual: boolean;
        migration: boolean;
        legacyMigrated: boolean;
        hasOtherDesktops?: boolean;
        recommendedSource?: SetupMigrationPreviewSummary | null;
        otherDesktops?: SetupMigrationSource[];
      };
    }
  | {
      ownerId: string;
      savedAt: number;
      action: 'checklist-banner';
      sourceName: string;
    };

export function saveSetupMigrationReloadResume(payload: SetupMigrationReloadResume): void {
  try {
    window.sessionStorage.setItem(RELOAD_RESUME_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
}

export function consumeSetupMigrationReloadResume(ownerId: string): SetupMigrationReloadResume | null {
  try {
    const raw = window.sessionStorage.getItem(RELOAD_RESUME_STORAGE_KEY);
    if (!raw) return null;
    window.sessionStorage.removeItem(RELOAD_RESUME_STORAGE_KEY);
    const parsed = JSON.parse(raw) as Partial<SetupMigrationReloadResume> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.ownerId !== ownerId ||
      typeof parsed.savedAt !== 'number' ||
      Date.now() - parsed.savedAt > RELOAD_RESUME_TTL_MS
    ) {
      return null;
    }
    if (
      parsed.action === 'walkthrough' ||
      parsed.action === 'open-item' ||
      parsed.action === 'guide' ||
      parsed.action === 'checklist-banner'
    ) {
      return parsed as SetupMigrationReloadResume;
    }
    return null;
  } catch {
    return null;
  }
}
