export const REVOKED_PEER_PROBE_BACKOFF_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
] as const;

export const REVOKED_PEER_TRANSIENT_BACKOFF_MS = [15_000, 60_000, 5 * 60_000] as const;
export const REVOKED_PEER_TRANSIENT_RETRY_MS = REVOKED_PEER_TRANSIENT_BACKOFF_MS[0];
export const REVOKED_PEER_RECONNECT_DUMP_WINDOW_MS = 5_000;
const MAX_BASELINE_ENTRIES = 1024;

export interface RevokedPeerPresenceInput {
  deviceId: string;
  deviceName: string;
  online: boolean;
  remoteControlEnabled: boolean;
  remoteDesktopEnabled?: boolean;
  busy?: boolean;
  appVersion?: string | null;
}

export type RevokedPeerPresenceDecision =
  | { action: 'ignore' }
  | { action: 'probe' }
  | { action: 'defer'; delayMs: number };

export interface RevokedPeerProbeEndResult {
  accepted: boolean;
  scheduleDeferredMs: number | null;
}

interface WsPresenceBaseline {
  online: boolean;
  remoteControlEnabled: boolean;
  remoteDesktopEnabled: boolean;
  busy: boolean;
  deviceName: string;
  appVersion: string;
}

interface RevokedEntry {
  consecutiveDenials: number;
  consecutiveTransientFailures: number;
  nextProbeAt: number;
  deferredNotBefore: number;
  probeInFlight: boolean;
  probeToken: number;
  revokedDuringProbeToken: number | null;
  deferredSignal: boolean;
  deferredName: string;
  awaitingInitialDirectoryVerify: boolean;
}

export interface RevokedPeerPresenceGateOptions {
  now?: () => number;
  jitter?: (delayMs: number) => number;
  backoffStepsMs?: readonly number[];
  transientRetryMs?: number;
  transientBackoffStepsMs?: readonly number[];
  reconnectDumpWindowMs?: number;
}

function defaultJitter(delayMs: number): number {
  return Math.round(delayMs * (0.85 + Math.random() * 0.3));
}

export function createRevokedPeerPresenceGate(options?: RevokedPeerPresenceGateOptions) {
  const now = options?.now ?? Date.now;
  const jitter = options?.jitter ?? defaultJitter;
  const backoffStepsMs = options?.backoffStepsMs?.length
    ? options.backoffStepsMs
    : REVOKED_PEER_PROBE_BACKOFF_MS;
  const transientBackoffStepsMs = options?.transientBackoffStepsMs?.length
    ? options.transientBackoffStepsMs
    : options?.transientRetryMs !== undefined
      ? [options.transientRetryMs, REVOKED_PEER_TRANSIENT_BACKOFF_MS[1], REVOKED_PEER_TRANSIENT_BACKOFF_MS[2]]
      : REVOKED_PEER_TRANSIENT_BACKOFF_MS;
  const reconnectDumpWindowMs =
    options?.reconnectDumpWindowMs ?? REVOKED_PEER_RECONNECT_DUMP_WINDOW_MS;

  const wsBaselines = new Map<string, WsPresenceBaseline>();
  const directoryUnavailable = new Set<string>();
  const reconnectDumpUntil = new Map<string, number>();
  const revoked = new Map<string, RevokedEntry>();

  const setBaseline = (deviceId: string, baseline: WsPresenceBaseline): void => {
    if (wsBaselines.has(deviceId)) {
      wsBaselines.delete(deviceId);
    } else if (wsBaselines.size >= MAX_BASELINE_ENTRIES) {
      const oldest = wsBaselines.keys().next().value;
      if (oldest !== undefined) wsBaselines.delete(oldest);
    }
    wsBaselines.set(deviceId, baseline);
  };

  const applyJitter = (delayMs: number): number => Math.max(0, jitter(delayMs));

  return {
    observeDirectory(device: {
      deviceId: string;
      online: boolean;
      remoteControlEnabled: boolean;
    }): void {
      if (!device.online || !device.remoteControlEnabled) {
        if (!directoryUnavailable.has(device.deviceId) && directoryUnavailable.size >= MAX_BASELINE_ENTRIES) {
          const oldest = directoryUnavailable.values().next().value;
          if (oldest !== undefined) directoryUnavailable.delete(oldest);
        }
        directoryUnavailable.add(device.deviceId);
        reconnectDumpUntil.delete(device.deviceId);
        const entry = revoked.get(device.deviceId);
        if (entry) {
          entry.deferredSignal = false;
          entry.deferredNotBefore = 0;
          entry.consecutiveTransientFailures = 0;
        }
      }
    },

    markRevoked(
      deviceId: string,
      name?: string,
      opts?: { verifyOnFirstOnlineDirectory?: boolean },
    ): void {
      const existing = revoked.get(deviceId);
      if (existing) {
        if (existing.probeInFlight) {
          existing.revokedDuringProbeToken = existing.probeToken;
        }
        if (opts?.verifyOnFirstOnlineDirectory !== true) {
          existing.awaitingInitialDirectoryVerify = false;
        }
        if (name) existing.deferredName = name;
        return;
      }
      revoked.set(deviceId, {
        consecutiveDenials: 0,
        consecutiveTransientFailures: 0,
        nextProbeAt: 0,
        deferredNotBefore: 0,
        probeInFlight: false,
        probeToken: 0,
        revokedDuringProbeToken: null,
        deferredSignal: false,
        deferredName: name ?? wsBaselines.get(deviceId)?.deviceName ?? deviceId,
        awaitingInitialDirectoryVerify: opts?.verifyOnFirstOnlineDirectory === true,
      });
    },

    consumeInitialDirectoryVerify(deviceId: string, name: string): RevokedPeerPresenceDecision {
      const entry = revoked.get(deviceId);
      if (!entry || !entry.awaitingInitialDirectoryVerify) return { action: 'ignore' };
      entry.awaitingInitialDirectoryVerify = false;
      entry.deferredName = name;
      entry.consecutiveTransientFailures = 0;
      directoryUnavailable.delete(deviceId);
      if (entry.probeInFlight) {
        entry.deferredSignal = true;
        return { action: 'ignore' };
      }
      const currentNow = now();
      if (currentNow < entry.nextProbeAt) {
        entry.deferredSignal = true;
        const delayMs = Math.max(0, entry.nextProbeAt - currentNow);
        entry.deferredNotBefore = Math.max(entry.deferredNotBefore, currentNow + delayMs);
        return { action: 'defer', delayMs };
      }
      entry.deferredNotBefore = 0;
      return { action: 'probe' };
    },

    clearRevoked(deviceId: string): void {
      revoked.delete(deviceId);
      reconnectDumpUntil.delete(deviceId);
    },

    isRevoked(deviceId: string): boolean {
      return revoked.has(deviceId);
    },

    isProbeInFlight(deviceId: string): boolean {
      return revoked.get(deviceId)?.probeInFlight === true;
    },

    isPeerAvailable(deviceId: string): boolean {
      if (directoryUnavailable.has(deviceId)) return false;
      const baseline = wsBaselines.get(deviceId);
      return !baseline || (baseline.online && baseline.remoteControlEnabled);
    },

    onLinkReconnected(revokedDeviceIds: Iterable<string>): void {
      const deadline = now() + reconnectDumpWindowMs;
      for (const deviceId of revokedDeviceIds) {
        if (!revoked.has(deviceId)) continue;
        reconnectDumpUntil.set(deviceId, deadline);
      }
    },

    markDeferredSignal(deviceId: string, name?: string): void {
      const entry = revoked.get(deviceId);
      if (!entry) return;
      entry.deferredSignal = true;
      if (name) entry.deferredName = name;
    },

    getDeferredDelayMs(deviceId: string): number | null {
      const entry = revoked.get(deviceId);
      if (!entry || !entry.deferredSignal || entry.probeInFlight) return null;
      const currentNow = now();
      return Math.max(0, entry.nextProbeAt - currentNow, entry.deferredNotBefore - currentNow);
    },

    evaluatePresence(snap: RevokedPeerPresenceInput): RevokedPeerPresenceDecision {
      const next: WsPresenceBaseline = {
        online: snap.online,
        remoteControlEnabled: snap.remoteControlEnabled,
        remoteDesktopEnabled: snap.remoteDesktopEnabled === true,
        busy: snap.busy === true,
        deviceName: snap.deviceName,
        appVersion: snap.appVersion ?? '',
      };
      const prev = wsBaselines.get(snap.deviceId);
      const wasDirectoryUnavailable = directoryUnavailable.delete(snap.deviceId);
      setBaseline(snap.deviceId, next);

      const entry = revoked.get(snap.deviceId);
      if (!entry) return { action: 'ignore' };
      entry.deferredName = snap.deviceName;

      if (!next.online || !next.remoteControlEnabled) {
        reconnectDumpUntil.delete(snap.deviceId);
        entry.deferredSignal = false;
        entry.deferredNotBefore = 0;
        entry.consecutiveTransientFailures = 0;
        return { action: 'ignore' };
      }

      const currentNow = now();
      const dumpUntil = reconnectDumpUntil.get(snap.deviceId);
      const isReconnectDump = dumpUntil !== undefined && currentNow <= dumpUntil;
      reconnectDumpUntil.delete(snap.deviceId);

      const wasPreviouslyAvailable =
        !wasDirectoryUnavailable && prev !== undefined && prev.online && prev.remoteControlEnabled;

      if (isReconnectDump && (!wasDirectoryUnavailable && (!prev || wasPreviouslyAvailable))) {
        entry.deferredSignal = true;
        entry.consecutiveTransientFailures = 0;
        const minReconnectDelay = applyJitter(backoffStepsMs[0] ?? 60_000);
        const delayMs = Math.max(
          entry.nextProbeAt - currentNow,
          entry.deferredNotBefore - currentNow,
          minReconnectDelay,
        );
        entry.deferredNotBefore = Math.max(entry.deferredNotBefore, currentNow + delayMs);
        if (entry.probeInFlight) return { action: 'ignore' };
        return { action: 'defer', delayMs };
      }

      if (wasPreviouslyAvailable) {
        const metadataChanged =
          prev.busy !== next.busy ||
          prev.remoteDesktopEnabled !== next.remoteDesktopEnabled ||
          prev.deviceName !== next.deviceName ||
          prev.appVersion !== next.appVersion;
        if (metadataChanged) return { action: 'ignore' };
      }

      entry.consecutiveTransientFailures = 0;
      if (entry.probeInFlight) {
        entry.deferredSignal = true;
        return { action: 'ignore' };
      }

      if (currentNow < entry.nextProbeAt) {
        entry.deferredSignal = true;
        const delayMs = Math.max(0, entry.nextProbeAt - currentNow);
        entry.deferredNotBefore = Math.max(entry.deferredNotBefore, currentNow + delayMs);
        return { action: 'defer', delayMs };
      }

      entry.deferredNotBefore = 0;
      return { action: 'probe' };
    },

    beginProbe(deviceId: string): number | null {
      const entry = revoked.get(deviceId);
      if (!entry || entry.probeInFlight) return null;
      entry.probeInFlight = true;
      entry.probeToken += 1;
      entry.revokedDuringProbeToken = null;
      entry.deferredSignal = false;
      entry.deferredNotBefore = 0;
      entry.awaitingInitialDirectoryVerify = false;
      return entry.probeToken;
    },

    endProbe(
      deviceId: string,
      token: number,
      outcome: 'granted' | 'denied' | 'transient' | 'aborted',
    ): RevokedPeerProbeEndResult {
      const entry = revoked.get(deviceId);
      if (!entry || entry.probeToken !== token) {
        return { accepted: false, scheduleDeferredMs: null };
      }
      entry.probeInFlight = false;
      if (outcome === 'aborted') {
        entry.deferredSignal = false;
        entry.deferredNotBefore = 0;
        entry.consecutiveTransientFailures = 0;
        return { accepted: true, scheduleDeferredMs: null };
      }
      const revokedMidProbe = entry.revokedDuringProbeToken === token;
      if (outcome === 'granted' && !revokedMidProbe) {
        revoked.delete(deviceId);
        reconnectDumpUntil.delete(deviceId);
        return { accepted: true, scheduleDeferredMs: null };
      }
      const currentNow = now();
      if (outcome === 'denied' || revokedMidProbe) {
        entry.consecutiveTransientFailures = 0;
        entry.consecutiveDenials += 1;
        const stepIndex = Math.min(entry.consecutiveDenials - 1, backoffStepsMs.length - 1);
        entry.nextProbeAt = currentNow + applyJitter(backoffStepsMs[stepIndex]!);
      } else {
        entry.consecutiveTransientFailures += 1;
        const stepIndex = Math.min(
          entry.consecutiveTransientFailures - 1,
          transientBackoffStepsMs.length - 1,
        );
        entry.nextProbeAt = Math.max(
          entry.nextProbeAt,
          currentNow + applyJitter(transientBackoffStepsMs[stepIndex]!),
        );
        const baseline = wsBaselines.get(deviceId);
        const peerAvailable =
          !directoryUnavailable.has(deviceId) &&
          (!baseline || (baseline.online && baseline.remoteControlEnabled));
        if (entry.consecutiveTransientFailures <= transientBackoffStepsMs.length && peerAvailable) {
          entry.deferredSignal = true;
        }
      }
      const scheduleDeferredMs = entry.deferredSignal
        ? Math.max(0, entry.nextProbeAt - currentNow, entry.deferredNotBefore - currentNow)
        : null;
      if (scheduleDeferredMs !== null) {
        entry.deferredNotBefore = Math.max(entry.deferredNotBefore, currentNow + scheduleDeferredMs);
      }
      return {
        accepted: true,
        scheduleDeferredMs,
      };
    },

    takeDeferredSignal(deviceId: string): { name: string } | null {
      const entry = revoked.get(deviceId);
      if (!entry || !entry.deferredSignal || entry.probeInFlight) return null;
      const baseline = wsBaselines.get(deviceId);
      if (baseline && (!baseline.online || !baseline.remoteControlEnabled)) {
        entry.deferredSignal = false;
        return null;
      }
      return { name: entry.deferredName };
    },

    forgetPeer(deviceId: string): void {
      revoked.delete(deviceId);
      wsBaselines.delete(deviceId);
      directoryUnavailable.delete(deviceId);
      reconnectDumpUntil.delete(deviceId);
    },

    resetAll(): void {
      revoked.clear();
      wsBaselines.clear();
      directoryUnavailable.clear();
      reconnectDumpUntil.clear();
    },
  };
}

export type RevokedPeerPresenceGate = ReturnType<typeof createRevokedPeerPresenceGate>;
