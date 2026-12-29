import { isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import {
  PLUGIN_IDLE_UPDATE_STATEFUL_SYSTEM_IDLE_SECONDS,
  type PluginIdleSystemState,
} from '../../../../desktop/src/main/plugin-market/idleUpgradePolicy.js';
import type { PluginIdleUpgradeRuntimeConfig } from '../../../../desktop/src/main/plugin-market/service.js';

const DEFAULT_SYSTEM_IDLE_SAMPLE_MAX_AGE_MS = 10_000;
const UNKNOWN_SYSTEM_IDLE: HostMarketSystemIdleSample = Object.freeze({
  idleState: 'unknown',
  idleTimeSeconds: 0,
});

export interface HostMarketSystemIdleSample {
  readonly idleState: PluginIdleSystemState;
  readonly idleTimeSeconds: number;
}

export interface HostMarketIdleUpgradePorts {
  readonly readSyncGlobalBusy?: (activityOnly: boolean) => boolean;
  readonly readAsyncGlobalBusy?: () => Promise<boolean>;
  readonly readPluginLastActivityAt?: (runtimeId: string) => number | null;
  readonly readPluginLastAutonomousActivityAt?: (runtimeId: string) => number | null;
  readonly readSystemIdle?: (thresholdSeconds: number) => HostMarketSystemIdleSample | null | undefined;
  readonly probeSystemIdleAsync?: (thresholdSeconds: number) => Promise<HostMarketSystemIdleSample | null | undefined>;
  readonly sampleMaxAgeMs?: number;
  readonly now?: () => number;
  readonly setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly clearIntervalFn?: (handle: ReturnType<typeof setInterval>) => void;
  readonly pollIntervalMs?: number;
  readonly quietPeriodMs?: number;
  readonly recentUseCooldownMs?: number;
  readonly autonomousGraceMs?: number;
  readonly resumeCooldownMs?: number;
  readonly statefulSystemIdleSeconds?: number;
}

export interface HostMarketIdleUpgradeGateDeps {
  readonly ports?: HostMarketIdleUpgradePorts;
  readonly readRuntimeLastActivityAt?: (runtimeId: string) => number | null;
  readonly readRuntimeLastAutonomousActivityAt?: (runtimeId: string) => number | null;
  readonly isClosed: () => boolean;
  readonly isOwnerCurrent: () => boolean;
  readonly isWriteHeld: () => boolean;
  readonly runDrain: (drain: () => Promise<void>) => Promise<void>;
}

function isValidSystemIdleState(value: unknown): value is PluginIdleSystemState {
  return value === 'active' || value === 'idle' || value === 'locked' || value === 'unknown';
}

function normalizeSystemIdleSample(
  value: HostMarketSystemIdleSample | null | undefined,
): HostMarketSystemIdleSample {
  if (!value || typeof value !== 'object') return UNKNOWN_SYSTEM_IDLE;
  if (!isValidSystemIdleState(value.idleState)) return UNKNOWN_SYSTEM_IDLE;
  if (typeof value.idleTimeSeconds !== 'number' || !Number.isFinite(value.idleTimeSeconds) || value.idleTimeSeconds < 0) {
    return UNKNOWN_SYSTEM_IDLE;
  }
  return {
    idleState: value.idleState,
    idleTimeSeconds: value.idleTimeSeconds,
  };
}

export function createHostMarketIdleUpgradeGate(deps: HostMarketIdleUpgradeGateDeps) {
  const { ports } = deps;
  const now = ports?.now ?? Date.now;
  const sampleMaxAgeMs =
    typeof ports?.sampleMaxAgeMs === 'number' && Number.isFinite(ports.sampleMaxAgeMs) && ports.sampleMaxAgeMs >= 0
      ? ports.sampleMaxAgeMs
      : DEFAULT_SYSTEM_IDLE_SAMPLE_MAX_AGE_MS;
  const statefulThresholdSeconds =
    ports?.statefulSystemIdleSeconds ?? PLUGIN_IDLE_UPDATE_STATEFUL_SYSTEM_IDLE_SECONDS;

  let disposed = false;
  let lastResumeAtMs: number | null = null;
  let cachedSample: {
    readonly sample: HostMarketSystemIdleSample;
    readonly sampledAtMs: number;
    readonly kind: 'sample' | 'locked';
  } | null = null;

  function isGateInactive(): boolean {
    return disposed || deps.isClosed() || !deps.isOwnerCurrent();
  }

  function readSyncGlobalBusy(activityOnly: boolean): boolean {
    if (isGateInactive() || isAppSessionBoundaryPending() || deps.isWriteHeld()) return true;
    if (!ports?.readSyncGlobalBusy) return false;
    try {
      return Boolean(ports.readSyncGlobalBusy(activityOnly));
    } catch {
      return true;
    }
  }

  async function readAsyncGlobalBusy(activityOnly: boolean): Promise<boolean> {
    if (readSyncGlobalBusy(activityOnly)) return true;
    if (ports?.readAsyncGlobalBusy) {
      try {
        if (await ports.readAsyncGlobalBusy()) return true;
      } catch {
        return true;
      }
    }
    if (readSyncGlobalBusy(activityOnly)) return true;
    if (activityOnly) return false;
    if (!ports?.readSystemIdle && ports?.probeSystemIdleAsync) {
      try {
        const probed = await ports.probeSystemIdleAsync(statefulThresholdSeconds);
        if (!isGateInactive()) {
          const normalized = normalizeSystemIdleSample(probed);
          if (normalized.idleState !== 'unknown') {
            cachedSample = { sample: normalized, sampledAtMs: now(), kind: 'sample' };
          } else if (cachedSample?.kind !== 'locked') {
            cachedSample = null;
          }
        }
      } catch {
        if (cachedSample?.kind !== 'locked') {
          cachedSample = null;
        }
      }
    }
    return readSyncGlobalBusy(activityOnly);
  }

  function readPluginLastActivityAt(runtimeId: string): number | null {
    if (isGateInactive()) return now();
    const reader = ports?.readPluginLastActivityAt ?? deps.readRuntimeLastActivityAt;
    if (!reader) return now();
    try {
      const value = reader(runtimeId);
      if (value === null) return null;
      return typeof value === 'number' && Number.isFinite(value) ? value : now();
    } catch {
      return now();
    }
  }

  function readPluginLastAutonomousActivityAt(runtimeId: string): number | null {
    if (isGateInactive()) return now();
    const reader = ports?.readPluginLastAutonomousActivityAt ?? deps.readRuntimeLastAutonomousActivityAt;
    if (!reader) {
      return (ports?.readPluginLastActivityAt ?? deps.readRuntimeLastActivityAt) ? null : now();
    }
    try {
      const value = reader(runtimeId);
      if (value === null) return null;
      return typeof value === 'number' && Number.isFinite(value) ? value : now();
    } catch {
      return now();
    }
  }

  function readSystemIdle(thresholdSeconds: number): HostMarketSystemIdleSample {
    if (isGateInactive()) return UNKNOWN_SYSTEM_IDLE;
    if (ports?.readSystemIdle) {
      try {
        return normalizeSystemIdleSample(ports.readSystemIdle(thresholdSeconds));
      } catch {
        return UNKNOWN_SYSTEM_IDLE;
      }
    }
    if (!cachedSample) return UNKNOWN_SYSTEM_IDLE;
    if (lastResumeAtMs !== null && cachedSample.sampledAtMs <= lastResumeAtMs) {
      cachedSample = null;
      return UNKNOWN_SYSTEM_IDLE;
    }
    if (cachedSample.kind === 'locked') {
      return cachedSample.sample;
    }
    const ageMs = now() - cachedSample.sampledAtMs;
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > sampleMaxAgeMs) {
      return UNKNOWN_SYSTEM_IDLE;
    }
    return cachedSample.sample;
  }

  function recordSystemIdleSample(sample: HostMarketSystemIdleSample | null | undefined): void {
    if (isGateInactive()) return;
    const normalized = normalizeSystemIdleSample(sample);
    cachedSample = normalized.idleState === 'unknown'
      ? null
      : { sample: normalized, sampledAtMs: now(), kind: 'sample' };
  }

  function notifyScreenLocked(): void {
    if (isGateInactive()) return;
    cachedSample = {
      sample: { idleState: 'locked', idleTimeSeconds: 0 },
      sampledAtMs: now(),
      kind: 'locked',
    };
  }

  function notifySystemResume(): void {
    if (disposed) return;
    lastResumeAtMs = now();
    cachedSample = null;
  }

  function dispose(): void {
    disposed = true;
    cachedSample = null;
  }

  const config: PluginIdleUpgradeRuntimeConfig = {
    readSyncGlobalBusy,
    readAsyncGlobalBusy,
    readPluginLastActivityAt,
    readPluginLastAutonomousActivityAt,
    readSystemIdle,
    runDrain: deps.runDrain,
    isWriteHeld: deps.isWriteHeld,
    ...(ports?.now ? { now: ports.now } : {}),
    ...(ports?.setIntervalFn ? { setIntervalFn: ports.setIntervalFn } : {}),
    ...(ports?.clearIntervalFn ? { clearIntervalFn: ports.clearIntervalFn } : {}),
    ...(ports?.pollIntervalMs !== undefined ? { pollIntervalMs: ports.pollIntervalMs } : {}),
    ...(ports?.quietPeriodMs !== undefined ? { quietPeriodMs: ports.quietPeriodMs } : {}),
    ...(ports?.recentUseCooldownMs !== undefined ? { recentUseCooldownMs: ports.recentUseCooldownMs } : {}),
    ...(ports?.autonomousGraceMs !== undefined ? { autonomousGraceMs: ports.autonomousGraceMs } : {}),
    ...(ports?.resumeCooldownMs !== undefined ? { resumeCooldownMs: ports.resumeCooldownMs } : {}),
    ...(ports?.statefulSystemIdleSeconds !== undefined ? { statefulSystemIdleSeconds: ports.statefulSystemIdleSeconds } : {}),
  };

  return {
    config,
    recordSystemIdleSample,
    notifyScreenLocked,
    notifySystemResume,
    dispose,
  };
}
