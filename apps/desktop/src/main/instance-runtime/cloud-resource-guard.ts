import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyProcess,
  createInitialResourceGuardState,
  evaluateResourceGuard,
  parseCgroupMemory,
  parseLoadAverage,
  parseMemoryInfo,
  parsePressureFile,
  type ClassifiedProcess,
  type ResourceGuardEvent,
  type ResourceGuardSample,
  type ResourceGuardState,
  type ResourceGuardThresholds,
} from './cloud-resource-guard-core.js';

const DEFAULT_INTERVAL_MS = 3_000;
const FORCE_KILL_DELAY_MS = 2_000;
const PROTECTED_OOM_SCORE_ADJ = -800;
const BUILD_OOM_SCORE_ADJ = 500;
const PROTECTED_NICE = -5;
const BUILD_NICE = 15;

export interface CloudResourceGuardLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

export interface CloudResourceGuardOptions {
  logger: CloudResourceGuardLogger;
  platform?: NodeJS.Platform;
  procRoot?: string;
  cgroupRoot?: string;
  uid?: number;
  now?: () => number;
  intervalMs?: number;
  thresholds?: Partial<ResourceGuardThresholds>;
  cpuCount?: number;
  readFile?: (file: string) => string;
  readDir?: (directory: string) => string[];
  statUid?: (target: string) => number;
  writeFile?: (file: string, content: string) => void;
  getNice?: (pid: number) => number;
  setNice?: (pid: number, value: number) => void;
  killProcess?: (pid: number, signal: NodeJS.Signals) => void;
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

export interface CloudResourceGuard {
  start(): void;
  stop(): void;
  tickOnce(): void;
}

function errorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}

export function createCloudResourceGuard(options: CloudResourceGuardOptions): CloudResourceGuard {
  if ((options.platform ?? process.platform) !== 'linux') {
    return { start() {}, stop() {}, tickOnce() {} };
  }
  const logger = options.logger;
  const procRoot = options.procRoot ?? '/proc';
  const uid = options.uid ?? process.getuid?.() ?? 0;
  const now = options.now ?? (() => Date.now());
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const cpuCount = options.cpuCount ?? os.cpus().length;
  const readFile = options.readFile ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  const readDir = options.readDir ?? ((directory: string) => fs.readdirSync(directory));
  const statUid = options.statUid ?? ((target: string) => fs.statSync(target).uid);
  const writeFile =
    options.writeFile ??
    ((file: string, content: string) => {
      fs.writeFileSync(file, content);
    });
  const getNice = options.getNice ?? ((pid: number) => os.getPriority(pid));
  const setNice =
    options.setNice ??
    ((pid: number, value: number) => {
      os.setPriority(pid, value);
    });
  const killProcess =
    options.killProcess ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(pid, signal);
    });
  const schedule =
    options.schedule ??
    ((callback: () => void, delayMs: number) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref();
      return () => clearTimeout(timer);
    });

  let state: ResourceGuardState = createInitialResourceGuardState();
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let sampleFailureActive = false;
  const escalationTimers = new Set<() => void>();
  const reportedIssues = new Set<string>();
  const appliedPolicies = new Map<number, ClassifiedProcess['role']>();

  function reportIssue(key: string, stage: string, pid: number, error: unknown): void {
    if (reportedIssues.has(key)) return;
    reportedIssues.add(key);
    logger.debug('cloud resource guard process update skipped', {
      stage,
      pid,
      code: errorCode(error),
    });
  }

  function readOptionalText(file: string): string {
    try {
      return readFile(file);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return '';
      throw error;
    }
  }

  function resolveCgroupRoot(): string | null {
    try {
      const text = readFile(path.join(procRoot, 'self', 'cgroup'));
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('0::')) continue;
        const relative = line.slice(3).trim().replace(/^\/+/, '');
        return relative ? path.join('/sys/fs/cgroup', relative) : '/sys/fs/cgroup';
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        reportIssue(`cgroup-root:${errorCode(error)}`, 'cgroup-root', 0, error);
      }
    }
    return null;
  }

  function readCgroupMemory() {
    const cgroupRoot = options.cgroupRoot ?? resolveCgroupRoot();
    if (!cgroupRoot) return null;
    const read = (name: string) => readOptionalText(path.join(cgroupRoot, name));
    return parseCgroupMemory({
      maxText: read('memory.max'),
      currentText: read('memory.current'),
      statText: read('memory.stat'),
      pressureText: read('memory.pressure'),
      swapMaxText: read('memory.swap.max'),
      swapCurrentText: read('memory.swap.current'),
    });
  }

  function buildSample(): ResourceGuardSample {
    const memory = parseMemoryInfo(readFile(path.join(procRoot, 'meminfo')));
    const memoryPressure = parsePressureFile(
      readOptionalText(path.join(procRoot, 'pressure', 'memory')),
    );
    const cpuPressure = parsePressureFile(readOptionalText(path.join(procRoot, 'pressure', 'cpu')));
    const load1 = parseLoadAverage(readFile(path.join(procRoot, 'loadavg')));
    let memoryTotalMiB = memory.totalMiB;
    let memoryAvailableMiB = memory.availableMiB;
    let swapTotalMiB = memory.swapTotalMiB;
    let swapUsedMiB = Math.max(0, memory.swapTotalMiB - memory.swapFreeMiB);
    let memoryPressureSome10 = memoryPressure.some10;
    let memoryPressureFull10 = memoryPressure.full10;
    const cgroup = readCgroupMemory();
    if (cgroup) {
      memoryTotalMiB = cgroup.memoryTotalMiB;
      memoryAvailableMiB = cgroup.memoryAvailableMiB;
      if (cgroup.swapTotalMiB !== null && cgroup.swapUsedMiB !== null) {
        swapTotalMiB = cgroup.swapTotalMiB;
        swapUsedMiB = cgroup.swapUsedMiB;
      }
      if (cgroup.memoryPressureSome10 !== null && cgroup.memoryPressureFull10 !== null) {
        memoryPressureSome10 = cgroup.memoryPressureSome10;
        memoryPressureFull10 = cgroup.memoryPressureFull10;
      }
    }
    return {
      nowMs: now(),
      memoryTotalMiB,
      memoryAvailableMiB,
      swapTotalMiB,
      swapUsedMiB,
      memoryPressureSome10,
      memoryPressureFull10,
      cpuPressureSome10: cpuPressure.some10,
      load1,
      cpuCount,
    };
  }

  function scanProcesses(): ClassifiedProcess[] {
    const processes: ClassifiedProcess[] = [];
    for (const entry of readDir(procRoot)) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number.parseInt(entry, 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      const procDirectory = path.join(procRoot, entry);
      try {
        if (statUid(procDirectory) !== uid) continue;
        const comm = readFile(path.join(procDirectory, 'comm')).trim();
        const argv = readFile(path.join(procDirectory, 'cmdline'))
          .split('\0')
          .filter((arg) => arg.length > 0);
        const classified = classifyProcess({ pid, comm, argv });
        if (classified) processes.push(classified);
      } catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT' || code === 'ESRCH') continue;
        reportIssue(`scan:${code}`, 'scan', pid, error);
      }
    }
    return processes;
  }

  function applyPolicy(processInfo: ClassifiedProcess): void {
    if (appliedPolicies.get(processInfo.pid) === processInfo.role) return;
    appliedPolicies.set(processInfo.pid, processInfo.role);
    const desiredAdj =
      processInfo.role === 'protected' ? PROTECTED_OOM_SCORE_ADJ : BUILD_OOM_SCORE_ADJ;
    const adjFile = path.join(procRoot, String(processInfo.pid), 'oom_score_adj');
    try {
      if (readFile(adjFile).trim() !== String(desiredAdj)) {
        writeFile(adjFile, String(desiredAdj));
      }
    } catch (error) {
      reportIssue(
        `oom:${processInfo.label}:${errorCode(error)}`,
        'oom_score_adj',
        processInfo.pid,
        error,
      );
    }
    const desiredNice = processInfo.role === 'protected' ? PROTECTED_NICE : BUILD_NICE;
    try {
      if (getNice(processInfo.pid) !== desiredNice) {
        setNice(processInfo.pid, desiredNice);
      }
    } catch (error) {
      reportIssue(`nice:${processInfo.label}:${errorCode(error)}`, 'nice', processInfo.pid, error);
    }
  }

  function logEvent(event: ResourceGuardEvent): void {
    const meta = {
      triggers: event.triggers,
      memoryAvailableMiB: event.memoryAvailableMiB,
      swapUsedMiB: event.swapUsedMiB,
      memoryPressureFull10: event.memoryPressureFull10,
      cpuPressureSome10: event.cpuPressureSome10,
      load1: event.load1,
      buildProcesses: event.buildProcesses,
      protectedProcesses: event.protectedProcesses,
    };
    if (event.type === 'pressure_started') {
      logger.warn('cloud resource pressure detected', meta);
    } else if (event.type === 'pressure_ended') {
      logger.info('cloud resource pressure cleared', meta);
    } else if (event.type === 'reclaim_builds') {
      logger.warn('reclaimed cloud host build processes', {
        ...meta,
        pids: event.reclaimedPids ?? [],
      });
    } else {
      logger.info('cloud resource guard sample', meta);
    }
  }

  function reclaim(pids: readonly number[]): void {
    const signaled = new Set<number>();
    for (const pid of pids) {
      try {
        killProcess(pid, 'SIGTERM');
        signaled.add(pid);
      } catch (error) {
        if (errorCode(error) !== 'ESRCH') {
          reportIssue(`sigterm:${errorCode(error)}`, 'sigterm', pid, error);
        }
      }
    }
    if (signaled.size === 0) return;
    let cancel: () => void = () => {};
    cancel = schedule(() => {
      escalationTimers.delete(cancel);
      if (stopped) return;
      const aliveBuildPids = new Set(
        scanProcesses()
          .filter((processInfo) => processInfo.role === 'build')
          .map((processInfo) => processInfo.pid),
      );
      for (const pid of signaled) {
        if (!aliveBuildPids.has(pid)) continue;
        try {
          killProcess(pid, 'SIGKILL');
        } catch (error) {
          if (errorCode(error) !== 'ESRCH') {
            reportIssue(`sigkill:${errorCode(error)}`, 'sigkill', pid, error);
          }
        }
      }
    }, FORCE_KILL_DELAY_MS);
    escalationTimers.add(cancel);
  }

  function tickOnce(): void {
    if (stopped) return;
    try {
      const sample = buildSample();
      const processes = scanProcesses();
      const alivePids = new Set(processes.map((processInfo) => processInfo.pid));
      for (const pid of appliedPolicies.keys()) {
        if (!alivePids.has(pid)) appliedPolicies.delete(pid);
      }
      for (const processInfo of processes) applyPolicy(processInfo);
      const result = evaluateResourceGuard({
        sample,
        processes,
        state,
        thresholds: options.thresholds,
      });
      state = result.state;
      for (const event of result.events) logEvent(event);
      if (result.reclaimPids.length > 0) reclaim(result.reclaimPids);
      if (sampleFailureActive) {
        sampleFailureActive = false;
        logger.info('cloud resource guard sampling recovered');
      }
    } catch (error) {
      if (!sampleFailureActive) {
        sampleFailureActive = true;
        logger.warn('cloud resource guard sampling failed', { code: errorCode(error) });
      }
    }
  }

  function start(): void {
    if (timer || stopped) return;
    tickOnce();
    timer = setInterval(tickOnce, intervalMs);
    timer.unref();
  }

  function stop(): void {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    for (const cancel of escalationTimers) cancel();
    escalationTimers.clear();
  }

  return { start, stop, tickOnce };
}

export function startCloudResourceGuard(options: CloudResourceGuardOptions): () => void {
  const guard = createCloudResourceGuard(options);
  guard.start();
  return () => guard.stop();
}
