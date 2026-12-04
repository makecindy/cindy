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
}
export function createRemoteControlAccess(ports: RemoteControlAccessPorts) {
const { readDeviceLinkSettings } = ports;


const listeners = new Set<Listener>();
let generation = 0;
let observed: boolean | null = null;
let observedRevocationVersion: number | null = null;
let notifiedGeneration = 0;
const deviceGenerations = new Map<string, number>();
const observedDeviceRevocationVersions = new Map<string, number>();
const DEVICE_GENERATION_LIMIT = 4096;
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

/**
 * Observe the shared settings file's persisted per-controller revocation version.
 * Catches cross-instance revoke-then-restore cycles without bumping unaffected peers.
 */
function observeDevice(deviceId: string): number {
  if (!deviceId) return 0;
  const persisted = effectiveControllerRevocationVersion(readDeviceLinkSettings(), deviceId);
  const prev = observedDeviceRevocationVersions.get(deviceId);
  if (prev === undefined) {
    if (observedDeviceRevocationVersions.size >= DEVICE_GENERATION_LIMIT) {
      observedDeviceRevocationVersions.delete(observedDeviceRevocationVersions.keys().next().value!);
    }
    observedDeviceRevocationVersions.set(deviceId, persisted);
    return deviceGenerations.get(deviceId) ?? 0;
  }
  if (persisted > prev) {
    observedDeviceRevocationVersions.set(deviceId, persisted);
    if (deviceGenerations.size >= DEVICE_GENERATION_LIMIT && !deviceGenerations.has(deviceId)) {
      deviceGenerations.delete(deviceGenerations.keys().next().value!);
    }
    const next = (deviceGenerations.get(deviceId) ?? 0) + 1;
    deviceGenerations.set(deviceId, next);
    return next;
  }
  return deviceGenerations.get(deviceId) ?? 0;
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

/** Per-controller access generation; only a revoke of that device advances it. */
function deviceAccessGeneration(deviceId: string): number {
  return observeDevice(deviceId);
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
  const persisted = effectiveControllerRevocationVersion(readDeviceLinkSettings(), deviceId);
  if (
    observedDeviceRevocationVersions.size >= DEVICE_GENERATION_LIMIT &&
    !observedDeviceRevocationVersions.has(deviceId)
  ) {
    observedDeviceRevocationVersions.delete(observedDeviceRevocationVersions.keys().next().value!);
  }
  observedDeviceRevocationVersions.set(
    deviceId,
    Math.max(observedDeviceRevocationVersions.get(deviceId) ?? 0, persisted),
  );
  if (deviceGenerations.size >= DEVICE_GENERATION_LIMIT && !deviceGenerations.has(deviceId)) {
    deviceGenerations.delete(deviceGenerations.keys().next().value!);
  }
  const next = (deviceGenerations.get(deviceId) ?? 0) + 1;
  deviceGenerations.set(deviceId, next);
  for (const listener of listeners) {
    try {
      listener({ deviceId });
    } catch {
      // A consumer cannot undo the revocation boundary.
    }
  }
  return next;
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
  // Absorb any persisted cross-instance revocation version on admission so
  // pre-revocation work is fenced before the newly restored grant begins.
  observeDevice(deviceId);
}

function onRemoteControlAccessChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
return { remoteControlAccessGeneration, syncRemoteControlAccessGeneration, deviceAccessGeneration, isControllerAccessAllowed, bumpDeviceAccessGeneration, noteControllerAccessDenied, noteControllerAccessAllowed, onRemoteControlAccessChanged };
}
