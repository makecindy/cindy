/**
 * Stable application-session identity shared by auth, local data and secret stores.
 *
 * Only the mode is persisted. A cloud owner is accepted only after auth has
 * verified a real membership for the current process; local mode always uses
 * the reserved owner below and never masquerades as a server user id.
 */
import os from 'node:os';
import { getUserDataDir } from './userDataPath.js';
import fs from 'node:fs';
import path from 'node:path';
import { dataOwnerStorageKey } from './dataOwnerPath.js';
import { configureOwnerContext, ownerScopedPath } from './ownerContext.js';

import { createLogger } from './logger.js';
import { createOverrideSettingsFile } from './maker-host/override-settings-file.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from './profile/profileRegistryModel.js';
import type { DataOwnerPushStamp } from '../shared/dataOwnerPush.js';

export type AppSessionMode = 'signed-out' | 'local' | 'cloud';

export interface ActiveAppSession {
  mode: AppSessionMode;
  dataOwnerId: string | null;
  generation: number;
}

/** Backward-compatible name for the canonical Profile model constant. */
export const LOCAL_DATA_OWNER_ID = LOCAL_PROFILE_DATA_OWNER_ID;

/** Filesystem/storage-safe opaque namespace for a data owner. */
export { dataOwnerStorageKey };

/**
 * Resolve private application state beneath the active owner's namespace.
 * Callers must not silently fall back to the shared userData root: doing so
 * would make signed-out startup or an account switch cross-contaminate data.
 */
configureOwnerContext({
  read: () => ({
    dataOwnerId: getActiveAppSession().dataOwnerId,
    generation: getActiveAppSession().generation,
    boundaryPending: isAppSessionBoundaryPending(),
  }),
  // Some services register before authentication settles. Give them an
  // ephemeral process namespace so they can initialize without ever
  // reading or writing a real owner's private state.
  fallbackBaseDir: () => path.join(os.tmpdir(), 'cindy-no-session', String(process.pid)),
});

export function ownerScopedUserDataPath(...parts: string[]): string {
  return ownerScopedPath(...parts);
}

interface PersistedAppSessionSettings {
  activeMode: AppSessionMode;
}

const log = createLogger('appSessionState');
const DEFAULTS: PersistedAppSessionSettings = { activeMode: 'signed-out' };

function settingsFilePath(): string {
  return path.join(getUserDataDir(), 'app-session.json');
}

function normalize(raw: unknown): PersistedAppSessionSettings {
  const activeMode =
    raw && typeof raw === 'object'
      ? (raw as { activeMode?: unknown }).activeMode
      : undefined;
  return {
    activeMode:
      activeMode === 'local' || activeMode === 'cloud' || activeMode === 'signed-out'
        ? activeMode
        : 'signed-out',
  };
}

const store = createOverrideSettingsFile<PersistedAppSessionSettings>({
  filePath: settingsFilePath,
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'app session',
});

let active: ActiveAppSession | null = null;
let boundaryDepth = 0;
// Changes only on a committed mode/data-owner transition. A projection repair can
// advance the window generation without ending the account's in-flight turns.
let dataOwnerLifetime = 0;
export function getDataOwnerLifetime(): number { return dataOwnerLifetime; }

let appSessionCommitBoundaryHook: (() => void) | null = null;
/** Request cancellation does not always end owner-bound OS processes (e.g. SSH). */
export interface AppSessionInvalidation {
  kind: 'boundary' | 'commit';
  ownerChanged: boolean;
  /** Only a known same-owner projection repair may preserve process continuity. */
  generationReason?: 'projection-repair';
}
const sessionInvalidationListeners = new Set<(change: AppSessionInvalidation) => void>();
const stableSessionListeners = new Set<() => void>();

/** Cancel owner-bound requests before teardown or a new generation becomes visible. */
export function onAppSessionInvalidated(listener: (change: AppSessionInvalidation) => void): () => void {
  sessionInvalidationListeners.add(listener);
  return () => { sessionInvalidationListeners.delete(listener); };
}

function invalidateSessionRequests(change: AppSessionInvalidation): void {
  for (const listener of sessionInvalidationListeners) listener(change);
}

/** Observe the committed owner once process-local session transitions have released. */
export function onAppSessionStable(listener: () => void): () => void {
  stableSessionListeners.add(listener);
  return () => { stableSessionListeners.delete(listener); };
}

function notifyStableSession(): void {
  if (boundaryDepth !== 0) return;
  for (const listener of stableSessionListeners) listener();
}

/**
 * Register synchronous owner-scoped runtime invalidation at the exact commit edge.
 * The hook runs after the commit has been accepted but before the new owner is
 * visible, so stale async work cannot resume into the next owner's process state.
 */
export function setAppSessionCommitBoundaryHook(hook: (() => void) | null): void {
  appSessionCommitBoundaryHook = hook;
}

function ensureLoaded(): ActiveAppSession {
  if (active) return active;
  const persistedMode = store.read().activeMode;
  // Cloud is only an intent at process start. It becomes an active session
  // after auth verifies the persisted refresh token and supplies its owner.
  const initialMode: AppSessionMode = persistedMode === 'local' ? 'local' : 'signed-out';
  active = {
    mode: initialMode,
    dataOwnerId: initialMode === 'local' ? LOCAL_DATA_OWNER_ID : null,
    generation: 0,
  };
  return active;
}

/** Pure inspection for settings projection; never loads or repairs persisted session intent. */
export function peekCommittedAppSession(): ActiveAppSession | null {
  return active ? { ...active } : null;
}

/**
 * Dev UI mock sandbox only: a profile that has never chosen a mode starts
 * account-free, as if "Skip login" had been chosen once. Any saved choice wins.
 */
export function startFreshProfileInLocalMode(): boolean {
  if (active || fs.existsSync(settingsFilePath())) return false;
  store.writePatch({ activeMode: 'local' });
  return true;
}

/**
 * The mode persisted by the last stable commit. Unlike the active session, a
 * `cloud` value here is still only an intent while auth verifies the account.
 */
export function getPersistedAppSessionMode(): AppSessionMode {
  return store.read().activeMode;
}

/** Read the last committed stable session. */
export function getActiveAppSession(): ActiveAppSession {
  return { ...ensureLoaded() };
}

/** Snapshot the owner boundary for a live main → renderer/device-link frame. */
export function getActiveDataOwnerPushStamp(): DataOwnerPushStamp {
  const session = ensureLoaded();
  return {
    dataOwnerId: session.dataOwnerId,
    ownerGeneration: session.generation,
  };
}

/**
 * Opaque key identifying "which account is active right now".
 *
 * Any owner-scoped read or write that spans an `await` must capture this before
 * the wait and re-check it after, then drop the operation when it no longer
 * matches — otherwise account A's data lands in account B's storage or UI.
 * `generation` advances on every mode/owner commit, so the key changes even if
 * the same owner is re-committed.
 *
 * Single source of truth on purpose: this invariant was first fixed per-call-site
 * and each missed call site became its own bug.
 */
export function activeOwnerScopeKey(): string {
  const session = ensureLoaded();
  return `${session.mode}:${session.dataOwnerId ?? 'none'}:${session.generation}`;
}

/**
 * Fail closed while owner-bound runtimes are being torn down or replaced.
 * The returned release function is idempotent so error paths can safely use it
 * from `finally` blocks.
 */
export function beginAppSessionBoundary(): () => void {
  boundaryDepth += 1;
  invalidateSessionRequests({ kind: 'boundary', ownerChanged: false });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    boundaryDepth = Math.max(0, boundaryDepth - 1);
    notifyStableSession();
  };
}

export function isAppSessionBoundaryPending(): boolean {
  return boundaryDepth > 0;
}

/** Backward-compatible alias for the process-local application transition. */
export function isAppSessionBoundaryLocallyPending(): boolean {
  return boundaryDepth > 0;
}

/**
 * Commit a stable session after its required runtime is ready.
 * Cloud commits require a verified membership id; local uses the reserved id.
 */
export function commitActiveAppSession(
  mode: AppSessionMode,
  cloudOwnerId?: string | null,
  forceBumpGeneration = false,
  generationReason?: 'projection-repair',
): ActiveAppSession {
  const previous = ensureLoaded();
  let dataOwnerId: string | null = null;
  if (mode === 'local') {
    dataOwnerId = LOCAL_DATA_OWNER_ID;
  } else if (mode === 'cloud') {
    const normalized = cloudOwnerId?.trim();
    if (!normalized) throw new Error('cloud app session requires a verified data owner');
    dataOwnerId = normalized;
  }
  const ownerChanged = previous.mode !== mode || previous.dataOwnerId !== dataOwnerId;

  if (!ownerChanged && !forceBumpGeneration) {
    return { ...previous };
  }

  store.writePatch({ activeMode: mode });
  invalidateSessionRequests({ kind: 'commit', ownerChanged, generationReason });
  if (ownerChanged) appSessionCommitBoundaryHook?.();
  active = {
    mode,
    dataOwnerId,
    generation: previous.generation + 1,
  };
  if (ownerChanged) dataOwnerLifetime++;
  log.info('stable app session committed', {
    mode,
    dataOwnerId,
    generation: active.generation,
  });
  notifyStableSession();
  return { ...active };
}

export function commitAccountFreeAppSession(mode: Extract<AppSessionMode, 'local' | 'signed-out'>, projectionRepaired: boolean): void {
  commitActiveAppSession(mode);
  if (projectionRepaired) commitActiveAppSession(mode, undefined, true, 'projection-repair');
}

/** Update only this process after a passive instance signs out or is quarantined. */
export function commitVolatileAppSession(
  mode: AppSessionMode,
  cloudOwnerId?: string | null,
  forceBumpGeneration = false,
  generationReason?: 'projection-repair',
): ActiveAppSession {
  const previous = ensureLoaded();
  let dataOwnerId: string | null = null;
  if (mode === 'local') {
    dataOwnerId = LOCAL_DATA_OWNER_ID;
  } else if (mode === 'cloud') {
    const normalized = cloudOwnerId?.trim();
    if (!normalized) throw new Error('cloud app session requires a verified data owner');
    dataOwnerId = normalized;
  }
  const ownerChanged = previous.mode !== mode || previous.dataOwnerId !== dataOwnerId;
  if (!ownerChanged && !forceBumpGeneration) {
    return { ...previous };
  }
  invalidateSessionRequests({ kind: 'commit', ownerChanged, generationReason });
  if (ownerChanged) appSessionCommitBoundaryHook?.();
  active = {
    mode,
    dataOwnerId,
    generation: previous.generation + 1,
  };
  if (ownerChanged) dataOwnerLifetime++;
  log.info('volatile app session committed', {
    mode,
    dataOwnerId,
    generation: active.generation,
  });
  notifyStableSession();
  return { ...active };
}

export const __testing = { normalize };
