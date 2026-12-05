/**
 * Process-local permission generation for the local "allow remote control" switch
 * and per-controller revocation, synchronized with the monotonic revocation versions
 * persisted under the shared settings write lock.
 *
 * A transition of the switch or an external instance's revoke-then-restore cycle ends
 * every routing context retained under the previous permission. Each process seeds its
 * baseline version from disk on first observation, so cross-instance revocations are
 * never missed even if the permission is restored before this process polls, while a
 * fresh restart never inherits stale in-memory state.
 */
import type { readDeviceLinkSettings } from './settings-store.desktop.js';
import { effectiveControllerRevocationVersion } from './settings-store.js';


export type RemoteControlAccessScope = 'all' | { deviceId: string };
type Listener = (scope: RemoteControlAccessScope) => void;
export interface RemoteControlAccessPorts {
readDeviceLinkSettings: typeof readDeviceLinkSettings;
/** Optional cap on in-memory per-device local bump entries (defaults to 4096; override in tests). */
deviceGenerationLimit?: number;
}
export function createRemoteControlAccess(ports: RemoteControlAccessPorts) {
const { readDeviceLinkSettings } = ports;
const deviceGenerationLimit =
  typeof ports.deviceGenerationLimit === 'number' &&
  Number.isSafeInteger(ports.deviceGenerationLimit) &&
  ports.deviceGenerationLimit >= 1
    ? ports.deviceGenerationLimit
    : 4096;


const listeners = new Set<Listener>();
let generation = 0;
let observed: boolean | null = null;
let observedRevocationVersion: number | null = null;
let notifiedGeneration = 0;
/**
 * Per-device in-memory bump watermark (only populated on explicit local revocations).
 * Evicting the oldest entry advances `localDeviceGenerationFloor`, and each local bump
 * allocates a strictly higher sequence number, while `deviceAccessGeneration(deviceId)`
 * adds the live persisted `effectiveControllerRevocationVersion(...)` directly from disk.
 * Therefore memory eviction can NEVER make an old captured generation match a later one.
 */
const deviceGenerations = new Map<string, number>();
let localDeviceGenerationFloor = 0;
/** Admission denials observed by this process; each transition ends the peer's routes once. */
const observedRevoked = new Set<string>();
const OBSERVED_REVOKED_LIMIT = 1024;

/**
 * Observe the shared settings file. Reading it here also catches an external
 * instance's write — including a disable-then-re-enable cycle whose intermediate
 * `false` snapshot was never seen — via `remoteControlRevocationVersion`.
 */
function observe(): boolean {
  const settings = readDeviceLinkSettings();
  const enabled = settings.remoteControlEnabled;
  const persistedVersion = settings.remoteControlRevocationVersion ?? 0;
  if (observed === null) {
    observed = enabled;
    observedRevocationVersion = persistedVersion;
    return false;
  }
  const enabledChanged = observed !== enabled;
  const versionAdvanced = persistedVersion > (observedRevocationVersion ?? 0);
  if (!enabledChanged && !versionAdvanced) return false;
  observed = enabled;
  if (versionAdvanced) observedRevocationVersion = persistedVersion;
  generation += 1;
  return true;
}

/** Read-only access for capture closures; a change observed here fences old captures. */
function remoteControlAccessGeneration(): number {
  observe();
  return generation;
}

/**
 * Explicit production entry called after the shared setting is written or an
 * external change is applied. It notifies consumers once per observed change so
 * they can tombstone entries even when the link-close never reaches them.
 */
function syncRemoteControlAccessGeneration(): number {
  observe();
  if (notifiedGeneration === generation) return generation;
  notifiedGeneration = generation;
  // A restore is a new permission, not a closure. Notifying on it would retire
  // contexts created under the newly restored permission before the owner poll
  // applies the restore. Stale contexts are still fenced by their captured
  // generation on the next executor read.
  if (readDeviceLinkSettings().remoteControlEnabled) return generation;
  for (const listener of listeners) {
    try {
      listener('all');
    } catch {
      // A consumer cannot undo the permission boundary.
    }
  }
  return generation;
}

/**
 * Per-controller access generation: sum of the monotonic in-memory bump watermark
 * (falling back to `localDeviceGenerationFloor` after memory eviction) and the live
 * persisted `effectiveControllerRevocationVersion` from shared settings.
 * Pure read — never mutates memory maps, so idle reads never trigger evictions.
 */
function deviceAccessGeneration(deviceId: string): number {
  if (!deviceId) return 0;
  const local = deviceGenerations.get(deviceId) ?? localDeviceGenerationFloor;
  const persisted = effectiveControllerRevocationVersion(readDeviceLinkSettings(), deviceId);
  return local + persisted;
}

/** The controller's per-device revocation is part of the same access scope. */
function isControllerAccessAllowed(deviceId: string): boolean {
  const allowed = !readDeviceLinkSettings().revokedControllers.includes(deviceId);
  // A live allowed observation (e.g. a new prepare after a restore) starts a
  // new denial episode; the next revoke must advance the generation again.
  if (allowed) observedRevoked.delete(deviceId);
  return allowed;
}

/**
 * Explicit revoke (local UI or the owner's external-settings poll). Only the
 * revoked device's retained contexts are fenced; a neighbor keeps its grant.
 */
function bumpDeviceAccessGeneration(deviceId: string): number {
  if (!deviceId) return 0;
  const currentLocal = Math.max(deviceGenerations.get(deviceId) ?? 0, localDeviceGenerationFloor);
  deviceGenerations.delete(deviceId);
  while (deviceGenerations.size >= deviceGenerationLimit) {
    const [evictedId, evictedLocal] = deviceGenerations.entries().next().value!;
    deviceGenerations.delete(evictedId);
    if (evictedLocal > localDeviceGenerationFloor) {
      localDeviceGenerationFloor = evictedLocal;
    }
  }
  const nextLocal = Math.max(currentLocal, localDeviceGenerationFloor) + 1;
  deviceGenerations.set(deviceId, nextLocal);
  for (const listener of listeners) {
    try {
      listener({ deviceId });
    } catch {
      // A consumer cannot undo the revocation boundary.
    }
  }
  return deviceAccessGeneration(deviceId);
}

/**
 * A real dispatch gate observed this controller as revoked. Bump only once per
 * observation episode; repeated denied requests must not churn generations or
 * lengthen any permission. A later allowed request clears the episode.
 */
function noteControllerAccessDenied(deviceId: string): void {
  if (!deviceId || observedRevoked.has(deviceId)) return;
  if (observedRevoked.size >= OBSERVED_REVOKED_LIMIT) {
    observedRevoked.delete(observedRevoked.values().next().value!);
  }
  observedRevoked.add(deviceId);
  bumpDeviceAccessGeneration(deviceId);
}

function noteControllerAccessAllowed(deviceId: string): void {
  observedRevoked.delete(deviceId);
}

function onRemoteControlAccessChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
return { remoteControlAccessGeneration, syncRemoteControlAccessGeneration, deviceAccessGeneration, isControllerAccessAllowed, bumpDeviceAccessGeneration, noteControllerAccessDenied, noteControllerAccessAllowed, onRemoteControlAccessChanged };
}
