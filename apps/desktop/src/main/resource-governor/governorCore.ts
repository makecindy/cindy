import type { AgentProcessPriority, AgentResourceSettings } from '../maker-host/agent-resource-settings-store.js';
import type { PowerConstraintReason } from './powerConstraintCore.js';

export const POWER_CONSTRAINED_HEAVY_COMMANDS = 2;
const STEP_DOWN_MS = 30_000;
const STEP_UP_MS = 15_000;
const FORGET_AFTER_IDLE_MS = 60_000;
const LAG_HOLD_MS = 60_000;

export interface ThreadCapSettings extends Pick<AgentResourceSettings, 'capToolchainThreads' | 'processPriority'> {
  keepProjectWorkers?: boolean;
}

export interface PowerNotice {
  reason: PowerConstraintReason;
}

export interface ResourceGovernorDeps {
  readSettings: () => AgentResourceSettings;
  isBalanced: (settings: AgentResourceSettings) => boolean;
  cpuHot: () => boolean;
  memoryTight: () => boolean;
  lagging: () => boolean;
  platform?: NodeJS.Platform;
  now?: () => number;
}

export function createAdaptiveLimit(deps: { cpuHot: () => boolean; severe: () => boolean; now: () => number }) {
  let current: number | undefined;
  let loweredAt = 0;
  let calmSince: number | undefined;
  let calledAt = -Infinity;

  return (base: number): number => {
    const at = deps.now();
    if (at - calledAt > FORGET_AFTER_IDLE_MS) current = calmSince = undefined;
    calledAt = at;
    if (base <= 1) {
      current = undefined;
      return base;
    }
    const severe = deps.severe();
    const strained = deps.cpuHot() || severe;
    const half = Math.floor(base / 2);
    if (strained) {
      calmSince = undefined;
      if (current === undefined || current > half) {
        current = half;
        loweredAt = at;
      } else if (severe && current > 1 && at - loweredAt >= STEP_DOWN_MS) {
        current = Math.floor(current / 2);
        loweredAt = at;
      }
    } else if (current !== undefined) {
      calmSince ??= at;
      const steps = Math.floor((at - calmSince) / STEP_UP_MS);
      calmSince += steps * STEP_UP_MS;
      current += steps;
      if (current >= base) current = calmSince = undefined;
    }
    return current ?? base;
  };
}

export function createResourceGovernor(deps: ResourceGovernorDeps) {
  const now = deps.now ?? Date.now;
  const platform = deps.platform ?? process.platform;
  const listeners = new Set<(notice: PowerNotice | null) => void>();
  const adaptiveLimit = createAdaptiveLimit({
    cpuHot: deps.cpuHot,
    severe: () => deps.memoryTight() || lagHeld(),
    now,
  });
  let powerReason: PowerConstraintReason | null = null;
  let declined = false;
  let slowing = false;
  let laggedAt = -Infinity;
  let published = 'null';

  function lagHeld(): boolean {
    if (deps.lagging()) laggedAt = now();
    return now() - laggedAt < LAG_HOLD_MS;
  }

  function saving(settings: AgentResourceSettings): boolean {
    return powerReason !== null && !declined && settings.saveWhenPowerIsShort;
  }

  function savingChanges(settings: AgentResourceSettings): boolean {
    const limit = settings.maxConcurrentCommands;
    return settings.processPriority !== 'lowest' || limit === 0 || limit > POWER_CONSTRAINED_HEAVY_COMMANDS;
  }

  function notice(): PowerNotice | null {
    const settings = deps.readSettings();
    return powerReason && slowing && saving(settings) && savingChanges(settings) ? { reason: powerReason } : null;
  }

  function publish(): void {
    const next = notice();
    const key = JSON.stringify(next);
    if (key === published) return;
    published = key;
    for (const listener of listeners) listener(next);
  }

  return {
    commandLimits(): { total: number; heavy: number } {
      const settings = deps.readSettings();
      const limit = settings.maxConcurrentCommands;
      const total = deps.isBalanced(settings) ? 0 : limit;
      const heavy = settings.capToolchainThreads ? adaptiveLimit(limit) : limit;
      if (!saving(settings)) return { total, heavy };
      return { total, heavy: Math.min(heavy > 0 ? heavy : Infinity, POWER_CONSTRAINED_HEAVY_COMMANDS) };
    },

    processPriority(): AgentProcessPriority {
      const settings = deps.readSettings();
      if (saving(settings)) return 'lowest';
      const onlyWhenSluggish = settings.processPriority === 'low' && (platform === 'darwin' || deps.isBalanced(settings));
      if (!onlyWhenSluggish) return settings.processPriority;
      if (!lagHeld()) return 'normal';
      return platform === 'darwin' ? 'lowest' : 'low';
    },

    commandThreadSettings(): ThreadCapSettings {
      const settings = deps.readSettings();
      const keepProjectWorkers = deps.isBalanced(settings);
      if (saving(settings)) return { capToolchainThreads: true, processPriority: 'lowest', keepProjectWorkers };
      const { capToolchainThreads, processPriority } = settings;
      return { capToolchainThreads, processPriority, keepProjectWorkers };
    },

    wantsPowerSamples(): boolean {
      return deps.readSettings().saveWhenPowerIsShort;
    },

    setPowerReason(reason: PowerConstraintReason | null): void {
      if (reason === null) declined = slowing = false;
      powerReason = reason;
      publish();
    },

    noteSlowedProcesses(count: number): void {
      if (count > 0 && saving(deps.readSettings())) slowing = true;
      publish();
    },

    declinePowerSaving(): void {
      if (powerReason !== null) declined = true;
      publish();
    },

    notice,

    refresh: publish,

    onNotice(listener: (notice: PowerNotice | null) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type ResourceGovernor = ReturnType<typeof createResourceGovernor>;
