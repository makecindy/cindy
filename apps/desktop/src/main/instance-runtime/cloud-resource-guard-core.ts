export interface MemoryInfo {
  totalMiB: number;
  availableMiB: number;
  swapTotalMiB: number;
  swapFreeMiB: number;
}

export interface PressureInfo {
  some10: number;
  full10: number;
}

export interface ResourceGuardSample {
  nowMs: number;
  memoryTotalMiB: number;
  memoryAvailableMiB: number;
  swapTotalMiB: number;
  swapUsedMiB: number;
  memoryPressureSome10: number;
  memoryPressureFull10: number;
  cpuPressureSome10: number;
  load1: number;
  cpuCount: number;
}

export interface ResourceGuardThresholds {
  memoryFloorMiB: number;
  memoryFloorRatio: number;
  memoryPressureFull10: number;
  swapFloorMiB: number;
  swapUsedRatio: number;
  swapPressureAvailableFloorMiB: number;
  swapPressureAvailableRatio: number;
  cpuOverloadPressure10: number;
  cpuOverloadLoadPerCpu: number;
  concurrentBuildClients: number;
  reclaimCooldownMs: number;
  heartbeatIntervalMs: number;
}

export const DEFAULT_RESOURCE_GUARD_THRESHOLDS: ResourceGuardThresholds = {
  memoryFloorMiB: 800,
  memoryFloorRatio: 0.1,
  memoryPressureFull10: 8,
  swapFloorMiB: 1500,
  swapUsedRatio: 0.75,
  swapPressureAvailableFloorMiB: 1400,
  swapPressureAvailableRatio: 0.2,
  cpuOverloadPressure10: 90,
  cpuOverloadLoadPerCpu: 4,
  concurrentBuildClients: 2,
  reclaimCooldownMs: 20_000,
  heartbeatIntervalMs: 60_000,
};

export interface ProcessIdentity {
  pid: number;
  comm: string;
  cmdline: string;
}

export type GuardProcessRole = 'protected' | 'build';

export interface ClassifiedProcess {
  pid: number;
  role: GuardProcessRole;
  label: string;
  buildClient: boolean;
}

export type ResourceGuardTrigger =
  | 'memory-available'
  | 'memory-pressure'
  | 'swap-pressure'
  | 'cpu-overload';

export interface ResourceGuardState {
  pressureActive: boolean;
  lastReclaimAtMs: number | null;
  lastHeartbeatAtMs: number | null;
}

export interface ResourceGuardEvent {
  type: 'pressure_started' | 'pressure_ended' | 'reclaim_builds' | 'heartbeat';
  nowMs: number;
  triggers: ResourceGuardTrigger[];
  memoryAvailableMiB: number;
  swapUsedMiB: number;
  memoryPressureFull10: number;
  cpuPressureSome10: number;
  load1: number;
  buildProcesses: number;
  protectedProcesses: number;
  reclaimedPids?: number[];
}

export interface ResourceGuardEvaluation {
  state: ResourceGuardState;
  reclaimPids: number[];
  events: ResourceGuardEvent[];
}

interface BuildMarker {
  marker: string;
  label: string;
  client: boolean;
}

const BUILD_MARKERS: readonly BuildMarker[] = [
  { marker: 'gradledaemon', label: 'gradle-daemon', client: false },
  { marker: 'gradlewrappermain', label: 'gradle-client', client: true },
  { marker: 'gradle-wrapper.jar', label: 'gradle-client', client: true },
  { marker: 'gradle-launcher', label: 'gradle-client', client: true },
  { marker: 'gradleworkermain', label: 'gradle-worker', client: false },
  { marker: 'kotlincompiledaemon', label: 'kotlin-daemon', client: false },
];

export function createInitialResourceGuardState(): ResourceGuardState {
  return { pressureActive: false, lastReclaimAtMs: null, lastHeartbeatAtMs: null };
}

function parseMiBFromKib(value: string | undefined): number {
  const kib = Number.parseInt(value ?? '0', 10);
  return Number.isFinite(kib) && kib > 0 ? Math.round(kib / 1024) : 0;
}

export function parseMemoryInfo(text: string): MemoryInfo {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator <= 0) continue;
    fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim().split(/\s+/)[0]);
  }
  return {
    totalMiB: parseMiBFromKib(fields.get('MemTotal')),
    availableMiB: parseMiBFromKib(fields.get('MemAvailable')),
    swapTotalMiB: parseMiBFromKib(fields.get('SwapTotal')),
    swapFreeMiB: parseMiBFromKib(fields.get('SwapFree')),
  };
}

function parseAvg10(parts: readonly string[]): number {
  for (const part of parts) {
    if (!part.startsWith('avg10=')) continue;
    const value = Number.parseFloat(part.slice('avg10='.length));
    return Number.isFinite(value) ? value : 0;
  }
  return 0;
}

export function parsePressureFile(text: string): PressureInfo {
  let some10 = 0;
  let full10 = 0;
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] === 'some') some10 = parseAvg10(parts.slice(1));
    else if (parts[0] === 'full') full10 = parseAvg10(parts.slice(1));
  }
  return { some10, full10 };
}

export function parseLoadAverage(text: string): number {
  const value = Number.parseFloat(text.trim().split(/\s+/)[0] ?? '');
  return Number.isFinite(value) ? value : 0;
}

export function classifyProcess(identity: ProcessIdentity): ClassifiedProcess | null {
  if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0) return null;
  const comm = identity.comm.trim().toLowerCase();
  const cmdline = identity.cmdline.toLowerCase();
  if (comm === 'cindy') {
    return { pid: identity.pid, role: 'protected', label: 'cindy', buildClient: false };
  }
  if (comm === 'xvfb') {
    return { pid: identity.pid, role: 'protected', label: 'display', buildClient: false };
  }
  if (cmdline.includes('daemon.mjs') && cmdline.includes('remote-desktop')) {
    return { pid: identity.pid, role: 'protected', label: 'remote-daemon', buildClient: false };
  }
  for (const rule of BUILD_MARKERS) {
    if (!cmdline.includes(rule.marker)) continue;
    return {
      pid: identity.pid,
      role: 'build',
      label: rule.label,
      buildClient: rule.client,
    };
  }
  return null;
}

function detectTriggers(
  sample: ResourceGuardSample,
  processes: readonly ClassifiedProcess[],
  thresholds: ResourceGuardThresholds,
): ResourceGuardTrigger[] {
  const triggers: ResourceGuardTrigger[] = [];
  const memoryFloor = Math.max(
    thresholds.memoryFloorMiB,
    sample.memoryTotalMiB * thresholds.memoryFloorRatio,
  );
  if (sample.memoryAvailableMiB < memoryFloor) triggers.push('memory-available');
  if (sample.memoryPressureFull10 >= thresholds.memoryPressureFull10) {
    triggers.push('memory-pressure');
  }
  const swapThreshold = Math.max(
    thresholds.swapFloorMiB,
    sample.swapTotalMiB * thresholds.swapUsedRatio,
  );
  const swapAvailableFloor = Math.max(
    thresholds.swapPressureAvailableFloorMiB,
    sample.memoryTotalMiB * thresholds.swapPressureAvailableRatio,
  );
  if (
    sample.swapTotalMiB > 0 &&
    sample.swapUsedMiB >= swapThreshold &&
    sample.memoryAvailableMiB < swapAvailableFloor
  ) {
    triggers.push('swap-pressure');
  }
  const buildClients = processes.filter(
    (process) => process.role === 'build' && process.buildClient,
  ).length;
  if (
    buildClients >= thresholds.concurrentBuildClients &&
    sample.cpuPressureSome10 >= thresholds.cpuOverloadPressure10 &&
    sample.load1 > sample.cpuCount * thresholds.cpuOverloadLoadPerCpu
  ) {
    triggers.push('cpu-overload');
  }
  return triggers;
}

function buildEvent(
  type: ResourceGuardEvent['type'],
  sample: ResourceGuardSample,
  triggers: readonly ResourceGuardTrigger[],
  processes: readonly ClassifiedProcess[],
): ResourceGuardEvent {
  return {
    type,
    nowMs: sample.nowMs,
    triggers: [...triggers],
    memoryAvailableMiB: sample.memoryAvailableMiB,
    swapUsedMiB: sample.swapUsedMiB,
    memoryPressureFull10: sample.memoryPressureFull10,
    cpuPressureSome10: sample.cpuPressureSome10,
    load1: sample.load1,
    buildProcesses: processes.filter((process) => process.role === 'build').length,
    protectedProcesses: processes.filter((process) => process.role === 'protected').length,
  };
}

export function evaluateResourceGuard(input: {
  sample: ResourceGuardSample;
  processes: readonly ClassifiedProcess[];
  state: ResourceGuardState;
  thresholds?: Partial<ResourceGuardThresholds>;
}): ResourceGuardEvaluation {
  const thresholds = { ...DEFAULT_RESOURCE_GUARD_THRESHOLDS, ...input.thresholds };
  const triggers = detectTriggers(input.sample, input.processes, thresholds);
  const pressure = triggers.length > 0;
  const next: ResourceGuardState = { ...input.state };
  const events: ResourceGuardEvent[] = [];
  if (pressure && !input.state.pressureActive) {
    events.push(buildEvent('pressure_started', input.sample, triggers, input.processes));
  } else if (!pressure && input.state.pressureActive) {
    events.push(buildEvent('pressure_ended', input.sample, triggers, input.processes));
  }
  next.pressureActive = pressure;
  const buildPids = input.processes
    .filter((process) => process.role === 'build')
    .map((process) => process.pid);
  const cooldownElapsed =
    input.state.lastReclaimAtMs === null ||
    input.sample.nowMs - input.state.lastReclaimAtMs >= thresholds.reclaimCooldownMs;
  const reclaimPids: number[] = [];
  if (pressure && buildPids.length > 0 && cooldownElapsed) {
    reclaimPids.push(...buildPids);
    next.lastReclaimAtMs = input.sample.nowMs;
    events.push({
      ...buildEvent('reclaim_builds', input.sample, triggers, input.processes),
      reclaimedPids: [...buildPids],
    });
  }
  if (
    input.state.lastHeartbeatAtMs === null ||
    input.sample.nowMs - input.state.lastHeartbeatAtMs >= thresholds.heartbeatIntervalMs
  ) {
    next.lastHeartbeatAtMs = input.sample.nowMs;
    events.push(buildEvent('heartbeat', input.sample, triggers, input.processes));
  }
  return { state: next, reclaimPids, events };
}
