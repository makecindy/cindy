import type { readDeviceLinkSettings } from './settings-store.desktop.js';


export type RemoteControlAccessScope = 'all' | { deviceId: string };
type Listener = (scope: RemoteControlAccessScope) => void;
export interface RemoteControlAccessPorts {
readDeviceLinkSettings: typeof readDeviceLinkSettings;
orderDeviceChange?: (peer: string, change: () => number) => Promise<number>;
}
export function createRemoteControlAccess(ports: RemoteControlAccessPorts) {
const { readDeviceLinkSettings } = ports;


const listeners = new Set<Listener>();
let generation = 0;
let observed: boolean | null = null;
let notifiedGeneration = 0;
const deviceGenerations = new Map<string, number>();
const DEVICE_GENERATION_LIMIT = 4096;
const observedRevoked = new Set<string>();
const OBSERVED_REVOKED_LIMIT = 1024;

function observe(): boolean {
  const enabled = readDeviceLinkSettings().remoteControlEnabled;
  if (observed === null) {
    observed = enabled;
    return false;
  }
  if (observed === enabled) return false;
  observed = enabled;
  generation += 1;
  return true;
}

function remoteControlAccessGeneration(): number {
  observe();
  return generation;
}

function syncRemoteControlAccessGeneration(): number {
  observe();
  if (notifiedGeneration === generation) return generation;
  notifiedGeneration = generation;
  if (readDeviceLinkSettings().remoteControlEnabled) return generation;
  for (const listener of listeners) {
    try {
      listener('all');
    } catch {
    }
  }
  return generation;
}

function deviceAccessGeneration(deviceId: string): number {
  return deviceGenerations.get(deviceId) ?? 0;
}

function isControllerAccessAllowed(deviceId: string): boolean {
  const allowed = !readDeviceLinkSettings().revokedControllers.includes(deviceId);
  if (allowed) observedRevoked.delete(deviceId);
  return allowed;
}

function bumpDeviceAccessGeneration(deviceId: string) {
  const advance = () => advanceDeviceGeneration(deviceId);
  return ports.orderDeviceChange ? ports.orderDeviceChange(deviceId, advance) : advance();
}

function advanceDeviceGeneration(deviceId: string): number {
  if (!deviceId) return 0;
  if (deviceGenerations.size >= DEVICE_GENERATION_LIMIT && !deviceGenerations.has(deviceId)) {
    deviceGenerations.delete(deviceGenerations.keys().next().value!);
  }
  const next = (deviceGenerations.get(deviceId) ?? 0) + 1;
  deviceGenerations.set(deviceId, next);
  for (const listener of listeners) {
    try {
      listener({ deviceId });
    } catch {
    }
  }
  return next;
}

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
