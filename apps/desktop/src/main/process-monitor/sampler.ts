import { localWindowsAgentKind, type ListLocalAgentProcesses } from './localWindowsAgent.js';
import type {
  ProcessMonitorSample,
  ProcessUsageEntry,
  ProcessUsageKind,
} from '../../shared/processMonitor.js';
import {
  collectDescendantPids,
  isElectronNodeUtilityCommandLine,
  type MonitoredAgentKind,
  type OsProcessRow,
  type OsProcessSnapshot,
} from './agent-scan.js';
import type { AgentProcessRegistration } from './codex-process-registry.js';

export interface ChromiumProcessMetric {
  pid: number;
  type: string;
  serviceName?: string;
  name?: string;
  cpu: { percentCPUUsage: number };
  memory: { workingSetSize: number };
}

interface SamplerLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface ProcessMonitorSamplerDeps {
  getMetrics(): ChromiumProcessMetric[];
  scanOsProcesses(): Promise<OsProcessSnapshot>;
  describeRendererProcess(pid: number): string | null;
  listLocalAgentProcesses?: ListLocalAgentProcesses;
  classify(cmdLineLower: string): MonitoredAgentKind | null;
  isAcpHarnessCommandLine?(cmdLineLower: string): boolean;
  resolveAgentProcessRegistration?(pid: number, purpose: 'sample'): AgentProcessRegistration | null;
  resolveSessionLabel?(sessionId: string): Promise<string | null> | string | null;
  isSessionBusy?(sessionId: string): boolean;
  selfPid: number;
  log: SamplerLogger;
  osScanIntervalMs?: number;
  deferOsScan?: boolean;
  now?: () => number;
  sessionLabelTtlMs?: number;
}

export const OS_SCAN_INTERVAL_MS = 5_000;

const AGENT_KIND_TO_USAGE_KIND: Record<MonitoredAgentKind, ProcessUsageKind> = {
  claude: 'agent-claude',
  codex: 'agent-codex',
  pi: 'agent-pi',
  acp: 'agent-acp',
};

export interface ProcessMonitorSampler {
  sample(): Promise<ProcessMonitorSample>;
}

export function createProcessMonitorSampler(
  deps: ProcessMonitorSamplerDeps,
): ProcessMonitorSampler {
  const osScanIntervalMs = deps.osScanIntervalMs ?? OS_SCAN_INTERVAL_MS;
  const now = deps.now ?? Date.now;

  let cachedSnapshot: OsProcessSnapshot = { rows: [], childrenByParent: new Map() };
  const sampledExecutions = new Map<number, string>();
  let snapshotStartedAtMs = Number.NEGATIVE_INFINITY;
  let cachedAtMs = Number.NEGATIVE_INFINITY;
  let scanInFlight: Promise<void> | null = null;
  const prevCpuTimes = new Map<
    number,
    { cpuTimeMs: number; atMs: number; startIdentity: string | null }
  >();
  const computedCpuPercentByPid = new Map<number, number>();

  const sessionLabelTtlMs = deps.sessionLabelTtlMs ?? 30_000;
  const sessionLabels = new Map<string, { label: string | null; atMs: number }>();

  function refreshSessionLabel(sessionId: string): void {
    const cached = sessionLabels.get(sessionId);
    if (cached && now() - cached.atMs < sessionLabelTtlMs) return;
    sessionLabels.set(sessionId, { label: cached?.label ?? null, atMs: now() });
    void (async () => {
      try {
        const label = (await deps.resolveSessionLabel?.(sessionId)) ?? null;
        const entry = sessionLabels.get(sessionId);
        if (entry) sessionLabels.set(sessionId, { label, atMs: entry.atMs });
      } catch {
        const entry = sessionLabels.get(sessionId);
        if (entry) sessionLabels.set(sessionId, { label: null, atMs: entry.atMs });
      }
    })();
  }

  function cachedSessionLabel(sessionId: string): string | null {
    refreshSessionLabel(sessionId);
    return sessionLabels.get(sessionId)?.label ?? null;
  }

  function onSnapshotRefreshed(snapshot: OsProcessSnapshot, atMs: number): void {
    cachedSnapshot = snapshot;
    sampledExecutions.clear();
    cachedAtMs = atMs;
    const alive = new Set<number>();
    for (const row of snapshot.rows) {
      alive.add(row.pid);
      if (row.cpuTimeMs == null) continue;
      const prev = prevCpuTimes.get(row.pid);
      prevCpuTimes.set(row.pid, {
        cpuTimeMs: row.cpuTimeMs,
        atMs,
        startIdentity: row.startIdentity,
      });
      const percent =
        prev &&
        prev.startIdentity === row.startIdentity &&
        atMs > prev.atMs &&
        row.cpuTimeMs > prev.cpuTimeMs
          ? ((row.cpuTimeMs - prev.cpuTimeMs) / (atMs - prev.atMs)) * 100
          : 0;
      computedCpuPercentByPid.set(row.pid, percent);
    }
    for (const pid of [...prevCpuTimes.keys()]) {
      if (!alive.has(pid)) {
        prevCpuTimes.delete(pid);
        computedCpuPercentByPid.delete(pid);
      }
    }
  }

  async function refreshSnapshotIfStale(): Promise<void> {
    const startedAtMs = now();
    if (startedAtMs - cachedAtMs < osScanIntervalMs) return;
    if (!scanInFlight) {
      scanInFlight = deps
        .scanOsProcesses()
        .then((snapshot) => {
          snapshotStartedAtMs = startedAtMs;
          onSnapshotRefreshed(snapshot, now());
        })
        .catch((err) => {
          onSnapshotRefreshed({ rows: [], childrenByParent: new Map() }, now());
          const errno = err as NodeJS.ErrnoException;
          deps.log.warn('process monitor os scan failed', {
            childProcessSource: 'process-monitor.os-process-scan',
            error: err instanceof Error ? err.message : String(err),
            ...(typeof errno?.code === 'string' ? { code: errno.code } : {}),
            ...(typeof errno?.syscall === 'string' ? { syscall: errno.syscall } : {}),
          });
        })
        .finally(() => {
          scanInFlight = null;
        });
    }
    await scanInFlight;
  }

  function rowCpuPercent(row: OsProcessRow): number {
    if (row.cpuPercent != null) return row.cpuPercent;
    return computedCpuPercentByPid.get(row.pid) ?? 0;
  }

  function isOsHelperProcess(row: OsProcessRow): boolean {
    return /(?:^|[\\/])conhost\.exe(?:\s|$)/i.test(row.cmdLineLower);
  }

  function collectAgentEntries(): ProcessUsageEntry[] {
    const { rows, childrenByParent } = cachedSnapshot;
    const rowByPid = new Map(rows.map((r) => [r.pid, r]));
    const entries: ProcessUsageEntry[] = [];
    const localProcesses = deps.listLocalAgentProcesses?.();
    const liveSessions = new Set<string>();
    const isAcpHarnessCmd = deps.isAcpHarnessCommandLine ?? isElectronNodeUtilityCommandLine;
    for (const row of rows) {
      if (row.ppid !== deps.selfPid) continue;
      const registration = deps.resolveAgentProcessRegistration?.(row.pid, 'sample') ?? null;
      const sampledInstance = sampledExecutions.get(row.pid);
      if (sampledInstance && sampledInstance !== registration?.instanceId) continue;
      const execution = registration?.role === 'task-executor' ? registration : null;
      if (execution) {
        if (!execution.sessionId || execution.registeredAtMs == null || execution.registeredAtMs > snapshotStartedAtMs) continue;
        sampledExecutions.set(row.pid, execution.instanceId);
      }
      const localKind = execution ? null : localWindowsAgentKind(row, registration, localProcesses);
      const kind: MonitoredAgentKind | null =
        execution?.kind ?? localKind ?? deps.classify(row.cmdLineLower) ??
        (registration?.kind === 'acp' && isAcpHarnessCmd(row.cmdLineLower) ? 'acp' : null);
      if (!kind) continue;
      const registrationMatchesKind = registration?.kind === kind;
      const registeredRole = registrationMatchesKind ? registration.role : null;
      const agentRole = kind === 'codex' && registeredRole !== 'task-executor' ? registeredRole : null;
      let cpuPercent = 0;
      let memoryKb = 0;
      let processCount = 0;
      for (const pid of collectDescendantPids(row.pid, childrenByParent)) {
        const member = rowByPid.get(pid);
        if (!member) continue;
        cpuPercent += rowCpuPercent(member);
        memoryKb += member.memoryKb;
        if (!isOsHelperProcess(member)) processCount += 1;
      }
      const terminable =
        row.startIdentity != null && registrationMatchesKind && registeredRole === 'task-host' &&
        (!localKind || !!registration?.osIdentity);
      const liveSessionId =
        registrationMatchesKind ? registration?.sessionId ?? null : null;
      const sessionLabel = liveSessionId ? cachedSessionLabel(liveSessionId) : null;
      if (liveSessionId) liveSessions.add(liveSessionId);
      entries.push({
        pid: row.pid,
        kind: AGENT_KIND_TO_USAGE_KIND[kind],
        label: kind === 'acp' && registrationMatchesKind ? registration?.label ?? null : null,
        cpuPercent,
        memoryKb,
        processCount,
        terminable,
        ...((terminable || sessionLabel) && registration ? { processInstanceId: registration.instanceId } : {}),
        ...(agentRole ? { agentRole } : {}),
        ...(registrationMatchesKind ? { registeredAtMs: registration.registeredAtMs } : {}),
        ...(sessionLabel && liveSessionId ? {
          sessionLabel,
          sessionId: liveSessionId,
          busy: deps.isSessionBusy?.(liveSessionId),
        } : {}),
      });
    }
    for (const sessionId of [...sessionLabels.keys()]) {
      if (!liveSessions.has(sessionId)) sessionLabels.delete(sessionId);
    }
    return entries;
  }

  function chromiumKind(type: string): ProcessUsageKind {
    switch (type) {
      case 'Browser':
        return 'main';
      case 'Tab':
        return 'renderer';
      case 'GPU':
        return 'gpu';
      default:
        return 'utility';
    }
  }

  function collectChromiumEntries(agentPids: Set<number>): ProcessUsageEntry[] {
    const entries: ProcessUsageEntry[] = [];
    for (const metric of deps.getMetrics()) {
      if (agentPids.has(metric.pid)) continue;
      const kind = chromiumKind(metric.type);
      let label: string | null = null;
      if (kind === 'renderer') {
        label = deps.describeRendererProcess(metric.pid);
      } else if (kind === 'utility') {
        label = metric.serviceName || metric.name || null;
      }
      entries.push({
        pid: metric.pid,
        kind,
        label,
        cpuPercent: metric.cpu?.percentCPUUsage ?? 0,
        memoryKb: metric.memory?.workingSetSize ?? 0,
        processCount: 1,
        terminable: false,
      });
    }
    return entries;
  }

  return {
    async sample(): Promise<ProcessMonitorSample> {
      const refresh = refreshSnapshotIfStale();
      if (deps.deferOsScan) void refresh;
      else await refresh;
      const atMs = now();
      const agentEntries = collectAgentEntries();
      const agentPids = new Set<number>();
      for (const entry of agentEntries) {
        for (const pid of collectDescendantPids(entry.pid, cachedSnapshot.childrenByParent)) {
          agentPids.add(pid);
        }
      }
      return {
        capturedAtMs: atMs,
        entries: [...collectChromiumEntries(agentPids), ...agentEntries],
      };
    },
  };
}
