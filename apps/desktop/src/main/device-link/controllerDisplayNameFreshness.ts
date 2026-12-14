export interface ControllerDisplayNameFreshnessTracker {
  epoch: number;
  directoryRequestSequence: number;
  epochByDevice: Map<string, number>;
  authoritativeNameByDevice: Map<string, string>;
}

export interface ControllerDisplayNameDirectoryDevice {
  deviceId?: unknown;
  name?: unknown;
}

export interface ControllerDisplayNameFreshnessSince {
  changedAfterRequest: boolean;
  authoritativeName: string | null;
}

type ControllerDisplayNameCandidate =
  { kind: 'valid'; name: string } | { kind: 'empty' } | { kind: 'placeholder' };

export function createControllerDisplayNameFreshnessTracker(): ControllerDisplayNameFreshnessTracker {
  return {
    epoch: 0,
    directoryRequestSequence: 0,
    epochByDevice: new Map(),
    authoritativeNameByDevice: new Map(),
  };
}

export function beginControllerDisplayNameDirectoryRequest(
  tracker: ControllerDisplayNameFreshnessTracker,
): number {
  tracker.directoryRequestSequence += 1;
  return tracker.directoryRequestSequence;
}

export function isLatestControllerDisplayNameDirectoryRequest(
  tracker: ControllerDisplayNameFreshnessTracker,
  sequence: number,
): boolean {
  return tracker.directoryRequestSequence === sequence;
}

function markControllerDisplayNamePresenceFresh(
  tracker: ControllerDisplayNameFreshnessTracker,
  deviceId: string,
): void {
  tracker.epoch += 1;
  tracker.epochByDevice.set(deviceId, tracker.epoch);
}

export function resetControllerDisplayNameFreshness(
  tracker: ControllerDisplayNameFreshnessTracker,
): void {
  tracker.epoch += 1;
  tracker.epochByDevice.clear();
  tracker.authoritativeNameByDevice.clear();
}

export function seedControllerDisplayNamesFromCache(
  cachedNames: Readonly<Record<string, string>>,
  freshness: ControllerDisplayNameFreshnessTracker,
  setDisplayName: (deviceId: string, name: string) => void,
): void {
  for (const [deviceId, name] of Object.entries(cachedNames)) {
    freshness.authoritativeNameByDevice.set(deviceId, name);
    setDisplayName(deviceId, name);
  }
}

export function getControllerDisplayNameFreshnessSince(
  tracker: ControllerDisplayNameFreshnessTracker,
  deviceId: string,
  requestEpoch: number,
): ControllerDisplayNameFreshnessSince {
  return {
    changedAfterRequest: (tracker.epochByDevice.get(deviceId) ?? 0) > requestEpoch,
    authoritativeName: tracker.authoritativeNameByDevice.get(deviceId) ?? null,
  };
}

function classifyControllerDisplayName(
  value: unknown,
  normalizeName: (name: string) => string | null,
): ControllerDisplayNameCandidate {
  if (typeof value !== 'string') return { kind: 'placeholder' };
  if (!value.trim()) return { kind: 'empty' };
  const normalized = normalizeName(value);
  return normalized ? { kind: 'valid', name: normalized } : { kind: 'placeholder' };
}

export function applyControllerDisplayNamePresence(options: {
  deviceId: string;
  name: unknown;
  selfName?: unknown;
  freshness: ControllerDisplayNameFreshnessTracker;
  normalizeName: (name: string) => string | null;
  setDisplayName: (deviceId: string, name: string) => void;
  setFallbackDisplayName: (deviceId: string, name: string) => void;
  rememberName: (deviceId: string, name: string) => void;
  forgetName: (deviceId: string) => void;
}): void {
  const candidate = classifyControllerDisplayName(options.name, options.normalizeName);
  if (candidate.kind === 'valid') {
    const hasSelfNameField = Object.prototype.hasOwnProperty.call(options, 'selfName');
    if (!hasSelfNameField) {
      if (options.freshness.authoritativeNameByDevice.has(options.deviceId)) return;
      options.setFallbackDisplayName(options.deviceId, candidate.name);
      return;
    }
    markControllerDisplayNamePresenceFresh(options.freshness, options.deviceId);
    options.freshness.authoritativeNameByDevice.set(options.deviceId, candidate.name);
    options.setDisplayName(options.deviceId, candidate.name);
    options.rememberName(options.deviceId, candidate.name);
  } else if (candidate.kind === 'empty') {
    markControllerDisplayNamePresenceFresh(options.freshness, options.deviceId);
    options.freshness.authoritativeNameByDevice.delete(options.deviceId);
    options.setDisplayName(options.deviceId, '');
    options.forgetName(options.deviceId);
  }
}

export function applyControllerDisplayNameDirectorySnapshot(options: {
  devices: readonly ControllerDisplayNameDirectoryDevice[];
  cachedNames: Readonly<Record<string, string>>;
  freshness: ControllerDisplayNameFreshnessTracker;
  requestEpoch: number;
  normalizeName: (name: string) => string | null;
  setDisplayName: (deviceId: string, name: string) => void;
  rememberName: (deviceId: string, name: string) => void;
  forgetName: (deviceId: string) => void;
}): void {
  for (const device of options.devices) {
    if (typeof device.deviceId !== 'string' || !device.deviceId.trim()) continue;
    const deviceId = device.deviceId.trim();
    if (
      getControllerDisplayNameFreshnessSince(options.freshness, deviceId, options.requestEpoch)
        .changedAfterRequest
    ) {
      continue;
    }

    const candidate = classifyControllerDisplayName(device.name, options.normalizeName);
    if (candidate.kind === 'valid') {
      options.freshness.authoritativeNameByDevice.set(deviceId, candidate.name);
      options.setDisplayName(deviceId, candidate.name);
      options.rememberName(deviceId, candidate.name);
    } else if (candidate.kind === 'empty') {
      options.freshness.authoritativeNameByDevice.delete(deviceId);
      options.setDisplayName(deviceId, '');
      options.forgetName(deviceId);
    } else {
      const cachedName = options.cachedNames[deviceId];
      if (cachedName) {
        options.freshness.authoritativeNameByDevice.set(deviceId, cachedName);
        options.setDisplayName(deviceId, cachedName);
      }
    }
  }
}
