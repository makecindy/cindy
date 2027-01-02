import { localWindowsAgentKind, type ListLocalAgentProcesses } from './localWindowsAgent.js';
import type { TerminateAgentProcessResult } from '../../shared/processMonitor.js';
import type { PinnedWindowsKillResult } from '../claude-orphan-reaper.js';
import { describeErrorChain } from '../utils/errorChain.js';
import type { MonitoredAgentKind, OsProcessSnapshot } from './agent-scan.js';
import {
  normalizeProcessExecutable,
  readRegisteredProcessIdentity,
  readRegisteredProcessIdentityAsync,
  resolveAgentProcessRegistration,
  type RegisteredProcessIdentity,
  type AgentProcessRegistration,
} from './codex-process-registry.js';
import { terminateSafePosixProcessTree } from './safe-posix-process-tree.js';
import {
  requireNonNegativeInt,
  requireObject,
  requireString,
  throwIpcError,
} from '../utils/ipcValidate.js';

export function createAgentProcessTermination({
  selfPid, listLocalAgentProcesses, classify, isAcpHarnessCmd, resolveAgentRegistration, ownershipScanSync,
  killTree, signalProcess, platform, log,
}: {
  selfPid: number;
  listLocalAgentProcesses?: ListLocalAgentProcesses;
  classify(command: string): MonitoredAgentKind | null;
  isAcpHarnessCmd(command: string): boolean;
  resolveAgentRegistration(pid: number): AgentProcessRegistration | null;
  ownershipScanSync(): OsProcessSnapshot;
  killTree(
    pid: number,
    children: Map<number, number[]>,
    original?: RegisteredProcessIdentity,
  ): boolean | PinnedWindowsKillResult;
  signalProcess(pid: number, signal: NodeJS.Signals): void;
  platform: NodeJS.Platform;
  log: { info(message: string, meta: Record<string, unknown>): void; warn(message: string, meta: Record<string, unknown>): void };
}) {
  return (rawRequest: unknown, assertCurrent?: () => void): TerminateAgentProcessResult => {
    assertCurrent?.();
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
        error: describeErrorChain(err),
      });
      throwIpcError('INTERNAL', 'failed to inspect process ownership');
    }
    const row = snapshot.rows.find((r) => r.pid === pid);
    const registration = row ? resolveAgentRegistration(row.pid) : null;
    const kind: MonitoredAgentKind | null =
      row && row.ppid === selfPid
        ? (registration?.osIdentity ? localWindowsAgentKind(row, registration, listLocalAgentProcesses?.()) : null) ??
          classify(row.cmdLineLower) ??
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
    const original = registration.osIdentity;
    const requireOsIdentity =
      Boolean(assertCurrent) || resolveAgentRegistration === resolveAgentProcessRegistration || original !== undefined;
    const check = () => {
      if (resolveAgentRegistration(pid)?.instanceId !== processInstanceId)
        throwIpcError('NOT_FOUND', 'Agent registration changed');
      if (requireOsIdentity) {
        const current = original && readRegisteredProcessIdentity(pid);
        if (
          !current ||
          !original ||
          current.start !== original.start ||
          normalizeProcessExecutable(current.executable, platform) !== normalizeProcessExecutable(original.executable, platform) ||
          current.commandHash !== original.commandHash
        )
          throwIpcError('NOT_FOUND', 'Agent process identity changed');
      }
      assertCurrent?.();
    };
    check();
    if (platform === 'win32') {
      const termination = original ? killTree(pid, new Map(), original) : killTree(pid, new Map());
      if (typeof termination === 'boolean') {
        if (!termination) {
          log.warn('process monitor Windows tree termination failed', { pid, kind });
          throwIpcError('INTERNAL', 'failed to terminate the agent process tree');
        }
      } else if (termination.status === 'identity-mismatch') {
        throwIpcError('NOT_FOUND', 'Agent process identity changed');
      } else if (termination.status === 'not-found') {
        throwIpcError('NOT_FOUND', 'process is no longer an agent process owned by this app');
      } else if (termination.status !== 'terminated') {
        log.warn('process monitor Windows tree termination failed', {
          pid,
          kind,
          status: termination.status,
          via: termination.via,
          reason: termination.reason,
        });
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
          signal: (target, signal) => {
            if (signal !== 'SIGCONT') {
              if (target === pid) check();
              else assertCurrent?.();
            }
            signalProcess(target, signal);
          },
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
          error: describeErrorChain(err),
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

export function createAsyncWindowsAgentProcessTermination({
  selfPid, listLocalAgentProcesses, classify, isAcpHarnessCmd, resolveAgentRegistration, ownershipScan,
  killTreeAsync, readIdentityAsync = readRegisteredProcessIdentityAsync, log,
}: {
  selfPid: number;
  listLocalAgentProcesses?: ListLocalAgentProcesses;
  classify(command: string): MonitoredAgentKind | null;
  isAcpHarnessCmd(command: string): boolean;
  resolveAgentRegistration(pid: number): AgentProcessRegistration | null;
  ownershipScan(): Promise<OsProcessSnapshot>;
  killTreeAsync(
    pid: number,
    original?: RegisteredProcessIdentity,
  ): Promise<boolean | PinnedWindowsKillResult>;
  readIdentityAsync?: (pid: number) => Promise<RegisteredProcessIdentity | null>;
  log: { info(message: string, meta: Record<string, unknown>): void; warn(message: string, meta: Record<string, unknown>): void };
}) {
  return async (rawRequest: unknown, assertCurrent?: () => void): Promise<TerminateAgentProcessResult> => {
    assertCurrent?.();
    const request = requireObject(rawRequest, 'request');
    const pid = requireNonNegativeInt(request.pid, 'pid');
    const processInstanceId = requireString(request.processInstanceId, 'processInstanceId');
    if (pid === selfPid || pid === 0) {
      throwIpcError('INVALID_PARAMS', 'pid is not a terminable process');
    }
    let snapshot: OsProcessSnapshot;
    try {
      snapshot = await ownershipScan();
    } catch (err) {
      log.warn('process monitor ownership scan failed', {
        error: describeErrorChain(err),
      });
      throwIpcError('INTERNAL', 'failed to inspect process ownership');
    }
    assertCurrent?.();
    const row = snapshot.rows.find((r) => r.pid === pid);
    const registration = row ? resolveAgentRegistration(row.pid) : null;
    const kind: MonitoredAgentKind | null =
      row && row.ppid === selfPid
        ? (registration?.osIdentity ? localWindowsAgentKind(row, registration, listLocalAgentProcesses?.()) : null) ??
          classify(row.cmdLineLower) ??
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
    const original = registration.osIdentity;
    const requireOsIdentity =
      Boolean(assertCurrent) || resolveAgentRegistration === resolveAgentProcessRegistration || original !== undefined;
    const assertRegistrationCurrent = () => {
      const current = resolveAgentRegistration(pid);
      if (current?.instanceId !== processInstanceId || current.kind !== kind || current.role !== 'task-host') {
        throwIpcError('NOT_FOUND', 'Agent registration changed');
      }
    };
    assertRegistrationCurrent();
    if (requireOsIdentity) {
      const current = original ? await readIdentityAsync(pid) : null;
      if (
        !current ||
        !original ||
        current.start !== original.start ||
        normalizeProcessExecutable(current.executable, 'win32') !== normalizeProcessExecutable(original.executable, 'win32') ||
        current.commandHash !== original.commandHash
      ) {
        throwIpcError('NOT_FOUND', 'Agent process identity changed');
      }
    }
    assertCurrent?.();
    assertRegistrationCurrent();
    const termination = original ? await killTreeAsync(pid, original) : await killTreeAsync(pid);
    if (typeof termination === 'boolean') {
      if (!termination) {
        log.warn('process monitor Windows tree termination failed', { pid, kind });
        throwIpcError('INTERNAL', 'failed to terminate the agent process tree');
      }
    } else if (termination.status === 'identity-mismatch') {
      throwIpcError('NOT_FOUND', 'Agent process identity changed');
    } else if (termination.status === 'not-found') {
      throwIpcError('NOT_FOUND', 'process is no longer an agent process owned by this app');
    } else if (termination.status !== 'terminated') {
      log.warn('process monitor Windows tree termination failed', {
        pid,
        kind,
        status: termination.status,
        via: termination.via,
        reason: termination.reason,
      });
      throwIpcError('INTERNAL', 'failed to terminate the agent process tree');
    }
    log.info('agent process tree terminated from resource usage panel', { pid, kind });
    return { pid, kind };
  };
}
