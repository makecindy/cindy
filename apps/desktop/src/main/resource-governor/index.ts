import {
  createHostMemorySampler,
  evaluateMemoryPressure,
  readDefaultHostMemory,
  resolveIdleResidentReclaimPolicy,
} from '../remote-agent/host/idleReclaimPolicy.js';
import { isBalancedAgentResources, readAgentResourceSettings } from '../maker-host/agent-resource-settings-store.js';
import { underCpuPressure } from '../maker-host/cpu-pressure.js';
import { createResourceGovernor, type ResourceGovernor } from './governorCore.js';

const MEMORY_SAMPLE_INTERVAL_MS = 15_000;
const LAG_WINDOW_MS = 30_000;

function createMemoryTightReader(): () => boolean {
  const { v8HeapDangerEnterRatio: _enter, v8HeapDangerExitRatio: _exit, ...policy } = resolveIdleResidentReclaimPolicy();
  const sampler = createHostMemorySampler(readDefaultHostMemory, {
    now: Date.now, sampleIntervalMs: MEMORY_SAMPLE_INTERVAL_MS, maxAgeMs: 4 * MEMORY_SAMPLE_INTERVAL_MS,
  });
  let tight = false;
  return () => {
    const sample = sampler.sample(Date.now());
    if (!sample) return false;
    const { totalBytes, availableBytes, pressureLevel, compressedBytes } = sample;
    tight = evaluateMemoryPressure({ totalBytes, availableBytes, pressureLevel, compressedBytes }, tight, policy).active;
    return tight;
  };
}

let readLastLagAt: () => number | null = () => null;
let governor: ResourceGovernor | undefined;

export function resourceGovernor(): ResourceGovernor {
  governor ??= createResourceGovernor({
    readSettings: readAgentResourceSettings,
    isBalanced: isBalancedAgentResources,
    cpuHot: underCpuPressure,
    memoryTight: createMemoryTightReader(),
    lagging: () => Date.now() - (readLastLagAt() ?? -Infinity) < LAG_WINDOW_MS,
  });
  return governor;
}

export function setLagSource(read: () => number | null): void {
  readLastLagAt = read;
}
