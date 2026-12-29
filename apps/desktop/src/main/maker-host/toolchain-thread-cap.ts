import os from 'node:os';
import { underCpuPressure } from './cpu-pressure.js';

import type {
  AgentProcessPriority,
  AgentResourceSettings,
} from './agent-resource-settings-store.js';
import { readAgentResourceSettings } from './agent-resource-settings-store.js';

export function recommendedToolchainThreads(
  priority: AgentProcessPriority,
  cores: number = os.availableParallelism(),
): number {
  const divisor = priority === 'lowest' ? 4 : 2;
  return Math.max(1, Math.ceil(cores / divisor));
}

export function computeToolchainThreadCapEnv(
  settings: Pick<AgentResourceSettings, 'capToolchainThreads' | 'processPriority'>,
  baseEnv: NodeJS.ProcessEnv,
  cores?: number,
  platform: NodeJS.Platform = process.platform,
  underPressure = false,
): Record<string, string> {
  if (!settings.capToolchainThreads) return {};
  const normalThreads = recommendedToolchainThreads(settings.processPriority, cores);
  const threads = underPressure ? Math.ceil(normalThreads / 2) : normalThreads;
  const desired: Record<string, string> = {
    VITEST_MAX_FORKS: String(threads),
    VITEST_MAX_THREADS: String(threads),
    CARGO_BUILD_JOBS: String(threads),
    GOMAXPROCS: String(threads),
    RAYON_NUM_THREADS: String(threads),
  };
  if (platform !== 'win32') {
    desired.MAKEFLAGS = `-j${threads}`;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(desired)) {
    if (baseEnv[key] === undefined) out[key] = value;
  }
  return out;
}

export function toolchainThreadCapEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const settings = readAgentResourceSettings();
  return computeToolchainThreadCapEnv(settings, baseEnv, undefined, process.platform,
    settings.capToolchainThreads && underCpuPressure());
}
