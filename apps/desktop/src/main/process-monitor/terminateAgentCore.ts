import type { TerminateAgentProcessResult } from '../../shared/processMonitor.js';
import type { MonitoredAgentKind, OsProcessSnapshot } from './agent-scan.js';
import type { AgentProcessRegistration } from './codex-process-registry.js';
import { terminateSafePosixProcessTree } from './safe-posix-process-tree.js';
import {
  requireNonNegativeInt,
  requireObject,
  requireString,
  throwIpcError,
} from '../utils/ipcValidate.js';

export function createAgentProcessTermination({
  selfPid, classify, isAcpHarnessCmd, resolveAgentRegistration, ownershipScanSync,
  killTree, signalProcess, platform, log,
}: {
  selfPid: number;
  classify(command: string): MonitoredAgentKind | null;
  isAcpHarnessCmd(command: string): boolean;
  resolveAgentRegistration(pid: number): AgentProcessRegistration | null;
  ownershipScanSync(): OsProcessSnapshot;
  killTree(pid: number, children: Map<number, number[]>): boolean;
  signalProcess(pid: number, signal: NodeJS.Signals): void;
  platform: NodeJS.Platform;
  log: { info(message: string, meta: Record<string, unknown>): void; warn(message: string, meta: Record<string, unknown>): void };
}) {
  return (rawRequest: unknown): TerminateAgentProcessResult => {
    const request = requireObject(rawRequest, 'request');
    const pid = requireNonNegativeInt(request.pid, 'pid');
    const processInstanceId = requireString(request.processInstanceId, 'processInstanceId');
    if (pid === selfPid || pid === 0) {
      throwIpcError('INVALID_PARAMS', 'pid is not a terminable process');
    }
    let snapshot: OsProcessSnapshot;
    try {
      snapshot = ownershipScanSync();
    } catch (err) {
      log.warn('process monitor ownership scan failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      throwIpcError('INTERNAL', 'failed to inspect process ownership');
    }
    const row = snapshot.rows.find((r) => r.pid === pid);
    const registration = row ? resolveAgentRegistration(row.pid) : null;
    const kind: MonitoredAgentKind | null =
      row && row.ppid === selfPid
        ? classify(row.cmdLineLower) ??
          (registration?.kind === 'acp' && isAcpHarnessCmd(row.cmdLineLower) ? 'acp' : null)
        : null;
    if (
      !row ||
      row.ppid !== selfPid ||
      !row.startIdentity ||
      !kind ||
      registration?.kind !== kind ||
      registration.role !== 'task-host' ||
      registration.instanceId !== processInstanceId
    ) {
      throwIpcError('NOT_FOUND', 'process is not an agent process owned by this app');
    }
    if (platform === 'win32') {
      if (!killTree(pid, new Map())) {
        throwIpcError('INTERNAL', 'failed to terminate the agent process tree');
      }
    } else {
      let terminationResult: ReturnType<typeof terminateSafePosixProcessTree>;
      try {
        terminationResult = terminateSafePosixProcessTree({
          rootPid: pid,
          rootStartIdentity: row.startIdentity,
          rootStateBeforeStop: row.state,
          scan: ownershipScanSync,
          signal: signalProcess,
          isExpectedRoot: (candidate) =>
            candidate.ppid === selfPid &&
            candidate.startIdentity === row.startIdentity &&
            (kind === 'acp'
              ? isAcpHarnessCmd(candidate.cmdLineLower) &&
                resolveAgentRegistration(candidate.pid)?.kind === 'acp' &&
                resolveAgentRegistration(candidate.pid)?.instanceId === processInstanceId
              : classify(candidate.cmdLineLower) === kind),
        });
      } catch (err) {
        log.warn('process monitor POSIX tree termination failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', 'failed to terminate the agent process tree');
      }
      if (terminationResult === 'root-not-found') {
        throwIpcError('NOT_FOUND', 'process is no longer an agent process owned by this app');
      }
    }
    log.info('agent process tree terminated from resource usage panel', { pid, kind });
    const result: TerminateAgentProcessResult = { pid, kind };
    return result;
  };
}
