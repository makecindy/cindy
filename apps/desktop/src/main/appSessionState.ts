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

export const LOCAL_DATA_OWNER_ID = LOCAL_PROFILE_DATA_OWNER_ID;

export { dataOwnerStorageKey };

configureOwnerContext({
  read: () => ({
    dataOwnerId: getActiveAppSession().dataOwnerId,
    generation: getActiveAppSession().generation,
    boundaryPending: isAppSessionBoundaryPending(),
  }),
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
let dataOwnerLifetime = 0;
export function getDataOwnerLifetime(): number { return dataOwnerLifetime; }

let appSessionCommitBoundaryHook: (() => void) | null = null;
const sessionInvalidationListeners = new Set<() => void>();
const sessionPreInvalidationListeners = new Set<() => void>();
const stableSessionListeners = new Set<() => void>();

const sessionCommittedListeners = new Set<() => void>();

export function onAppSessionCommitted(listener: () => void): () => void {
  sessionCommittedListeners.add(listener);
  return () => { sessionCommittedListeners.delete(listener); };
}

function notifySessionCommitted(): void {
  for (const listener of sessionCommittedListeners) {
    try { listener(); }
    catch (error) { log.error('app session committed listener failed', error); }
  }
}

export function onAppSessionInvalidated(listener: () => void): () => void {
  sessionInvalidationListeners.add(listener);
  return () => { sessionInvalidationListeners.delete(listener); };
}

export function onAppSessionPreInvalidation(listener: () => void): () => void {
  sessionPreInvalidationListeners.add(listener);
  return () => { sessionPreInvalidationListeners.delete(listener); };
}

export function prepareAppSessionInvalidation(): void {
  for (const listener of sessionPreInvalidationListeners) listener();
}

function invalidateSessionRequests(): void {
  for (const listener of sessionInvalidationListeners) listener();
}

export function onAppSessionStable(listener: () => void): () => void {
  stableSessionListeners.add(listener);
  return () => { stableSessionListeners.delete(listener); };
}

function notifyStableSession(): void {
  if (boundaryDepth !== 0) return;
  for (const listener of stableSessionListeners) listener();
}

export function setAppSessionCommitBoundaryHook(hook: (() => void) | null): void {
  appSessionCommitBoundaryHook = hook;
}

function ensureLoaded(): ActiveAppSession {
  if (active) return active;
  const persistedMode = store.read().activeMode;
  const initialMode: AppSessionMode = persistedMode === 'local' ? 'local' : 'signed-out';
  active = {
    mode: initialMode,
    dataOwnerId: initialMode === 'local' ? LOCAL_DATA_OWNER_ID : null,
    generation: 0,
  };
  return active;
}

export function peekCommittedAppSession(): ActiveAppSession | null {
  return active ? { ...active } : null;
}

export function startFreshProfileInLocalMode(): boolean {
  if (active || fs.existsSync(settingsFilePath())) return false;
  store.writePatch({ activeMode: 'local' });
  return true;
}

export function getPersistedAppSessionMode(): AppSessionMode {
  return store.read().activeMode;
}

export function getActiveAppSession(): ActiveAppSession {
  return { ...ensureLoaded() };
}

export function getActiveDataOwnerPushStamp(): DataOwnerPushStamp {
  const session = ensureLoaded();
  return {
    dataOwnerId: session.dataOwnerId,
    ownerGeneration: session.generation,
  };
}

export function activeOwnerScopeKey(): string {
  const session = ensureLoaded();
  return `${session.mode}:${session.dataOwnerId ?? 'none'}:${session.generation}`;
}

export function activeDataOwnerStorageKey(): string {
  const ownerId = ensureLoaded().dataOwnerId;
  return ownerId ? dataOwnerStorageKey(ownerId) : 'none';
}

export function activeProfileStorageKey(): string {
  return dataOwnerStorageKey(path.resolve(getUserDataDir()));
}

export function beginAppSessionBoundary(): () => void {
  prepareAppSessionInvalidation();
  boundaryDepth += 1;
  invalidateSessionRequests();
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

export function isAppSessionBoundaryLocallyPending(): boolean {
  return boundaryDepth > 0;
}

export function commitActiveAppSession(
  mode: AppSessionMode,
  cloudOwnerId?: string | null,
  forceBumpGeneration = false,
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

  prepareAppSessionInvalidation();
  store.writePatch({ activeMode: mode });
  invalidateSessionRequests();
  if (ownerChanged) appSessionCommitBoundaryHook?.();
  active = {
    mode,
    dataOwnerId,
    generation: previous.generation + 1,
  };
  if (ownerChanged) dataOwnerLifetime++;
  notifySessionCommitted();
  log.info('stable app session committed', {
    mode,
    dataOwnerId,
    generation: active.generation,
  });
  notifyStableSession();
  return { ...active };
}

export function commitVolatileAppSession(
  mode: AppSessionMode,
  cloudOwnerId?: string | null,
  forceBumpGeneration = false,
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
  prepareAppSessionInvalidation();
  invalidateSessionRequests();
  if (ownerChanged) appSessionCommitBoundaryHook?.();
  active = {
    mode,
    dataOwnerId,
    generation: previous.generation + 1,
  };
  if (ownerChanged) dataOwnerLifetime++;
  notifySessionCommitted();
  log.info('volatile app session committed', {
    mode,
    dataOwnerId,
    generation: active.generation,
  });
  notifyStableSession();
  return { ...active };
}

export const __testing = { normalize };
