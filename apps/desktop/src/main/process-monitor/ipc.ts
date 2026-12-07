import { BrowserWindow, app, ipcMain, webContents, type WebContents } from 'electron';

import {
  PROCESS_MONITOR_SAMPLE_CHANNEL,
  PROCESS_MONITOR_SUBSCRIBE_CHANNEL,
  PROCESS_MONITOR_TERMINATE_CHANNEL,
  PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL,
  type ProcessMonitorSample,
  type TerminateAgentProcessResult,
} from '../../shared/processMonitor.js';
import { registerUserDataMarkers } from '../agent-process-priority.js';
import { killProcessTree } from '../claude-orphan-reaper.js';
import { createLogger } from '../logger';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../security/trustedAppRenderer.js';
import {
  requireNonNegativeInt,
  requireObject,
  requireString,
  throwIpcError,
} from '../utils/ipcValidate.js';
import {
  classifyMonitoredAgentCommandLine,
  isElectronNodeUtilityCommandLine,
  registerPiUserDataMarkers,
  scanOsProcesses,
  scanOsProcessesSync,
  type MonitoredAgentKind,
  type OsProcessSnapshot,
} from './agent-scan.js';
import {
  resolveAgentProcessRegistration,
  type AgentProcessRegistration,
} from './codex-process-registry.js';
import { terminateSafePosixProcessTree } from './safe-posix-process-tree.js';
import {
  createProcessMonitorSampler,
  type ProcessMonitorSampler,
} from './sampler.js';

export const SAMPLE_INTERVAL_MS = 2_000;

interface IpcLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface ProcessMonitorIpcOptions {
  sampler?: ProcessMonitorSampler;
  scanOsProcessesSync?: () => OsProcessSnapshot;
  scanOsProcesses?: () => Promise<OsProcessSnapshot>;
  resolveSessionLabel?: (sessionId: string) => Promise<string | null> | string | null;
  allowsSampling?: (sender: WebContents) => boolean;
  classify?: (cmdLineLower: string) => MonitoredAgentKind | null;
  isAcpHarnessCommandLine?: (cmdLineLower: string) => boolean;
  resolveAgentProcessRegistration?: (pid: number) => AgentProcessRegistration | null;
  onScriptProcessTerminated?: (pid: number) => void;
  killProcessTree?: (pid: number, childrenByParent: Map<number, number[]>) => boolean;
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
  platform?: NodeJS.Platform;
  selfPid?: number;
  sampleIntervalMs?: number;
  log?: IpcLogger;
}

let registered = false;

export function registerProcessMonitorIpc(opts: ProcessMonitorIpcOptions = {}): void {
  if (registered) return;
  registered = true;

  const log = opts.log ?? createLogger('process-monitor');
  const selfPid = opts.selfPid ?? process.pid;
  const classify = opts.classify ?? classifyMonitoredAgentCommandLine;
  const isAcpHarnessCmd = opts.isAcpHarnessCommandLine ?? isElectronNodeUtilityCommandLine;
  const resolveAgentRegistration =
    opts.resolveAgentProcessRegistration ?? resolveAgentProcessRegistration;
  const sampleScan = opts.scanOsProcesses ?? scanOsProcesses;
  const ownershipScanSync = opts.scanOsProcessesSync ?? scanOsProcessesSync;
  const killTree = opts.killProcessTree ?? killProcessTree;
  const signalProcess =
    opts.signalProcess ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(pid, signal);
    });
  const platform = opts.platform ?? process.platform;
  const sampleIntervalMs = opts.sampleIntervalMs ?? SAMPLE_INTERVAL_MS;
  let windowsScanSourceLogged = false;
  const sampleScanWithSource = (): Promise<OsProcessSnapshot> => {
    if (platform === 'win32' && !windowsScanSourceLogged) {
      windowsScanSourceLogged = true;
      log.info('Windows OS process scan requested by resource usage sampling', {
        childProcessSource: 'process-monitor.windows-os-scan',
      });
    }
    return sampleScan();
  };

  if (!opts.sampler) {
    try {
      const userData = app.getPath('userData');
      registerUserDataMarkers(userData);
      registerPiUserDataMarkers(userData);
    } catch (err) {
      log.warn('userData marker registration failed; static brand markers only', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const sampler =
    opts.sampler ??
    createProcessMonitorSampler({
      getMetrics: () => app.getAppMetrics(),
      scanOsProcesses: sampleScanWithSource,
      describeRendererProcess: describeRendererProcessByPid,
      classify,
      isAcpHarnessCommandLine: isAcpHarnessCmd,
      resolveAgentProcessRegistration: resolveAgentRegistration,
      resolveSessionLabel: opts.resolveSessionLabel,
      selfPid,
      log,
      deferOsScan: platform === 'win32',
    });

  const subscribers = new Set<WebContents>();
  const destroyListeners = new WeakMap<WebContents, () => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let sampling = false;

  function samplingAllowed(wc: WebContents): boolean {
    return !opts.allowsSampling || opts.allowsSampling(wc);
  }

  function hasActiveSubscriber(): boolean {
    let active = false;
    for (const wc of [...subscribers]) {
      if (wc.isDestroyed()) {
        dropSubscriber(wc);
        continue;
      }
      if (samplingAllowed(wc)) active = true;
    }
    return active;
  }

  function publishSample(sample: ProcessMonitorSample): void {
    for (const wc of [...subscribers]) {
      if (wc.isDestroyed()) {
        dropSubscriber(wc);
        continue;
      }
      if (!samplingAllowed(wc)) continue;
      if (!isTrustedAppRendererWindow(BrowserWindow.fromWebContents(wc))) {
        dropSubscriber(wc);
        continue;
      }
      try {
        wc.send(PROCESS_MONITOR_SAMPLE_CHANNEL, sample);
      } catch {
      }
    }
  }

  function dropSubscriber(wc: WebContents): void {
    subscribers.delete(wc);
    const destroyListener = destroyListeners.get(wc);
    if (destroyListener) {
      wc.removeListener('destroyed', destroyListener);
      destroyListeners.delete(wc);
    }
    if (subscribers.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function tick(): Promise<void> {
    if (sampling || !hasActiveSubscriber()) return;
    sampling = true;
    try {
      const sample = await sampler.sample();
      publishSample(sample);
    } catch (err) {
      log.warn('process monitor sample failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      sampling = false;
    }
  }

  ipcMain.handle(PROCESS_MONITOR_SUBSCRIBE_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    const wc = event.sender;
    if (!samplingAllowed(wc)) {
      log.info('process monitor subscription deferred while resource window is prewarmed', {
        source: 'resource-usage-window-prewarm',
      });
    }
    if (!subscribers.has(wc)) {
      const destroyListener = () => dropSubscriber(wc);
      subscribers.add(wc);
      destroyListeners.set(wc, destroyListener);
      wc.once('destroyed', destroyListener);
    }
    if (!timer) {
      timer = setInterval(() => {
        void tick();
      }, sampleIntervalMs);
      timer.unref?.();
    }
    void tick();
  });

  ipcMain.handle(PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    dropSubscriber(event.sender);
  });

  ipcMain.handle(PROCESS_MONITOR_TERMINATE_CHANNEL, (event, rawRequest: unknown) => {
    assertTrustedAppRendererEvent(event);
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
          (registration?.kind === 'acp' && isAcpHarnessCmd(row.cmdLineLower)
            ? 'acp'
            : registration?.kind === 'script'
              ? 'script'
              : null)
        : null;
    const registeredRole = registration?.kind === kind ? registration.role : null;
    const roleAllowed =
      registeredRole === 'task-host' || (kind === 'script' && registeredRole === 'control-plane-service');
    if (
      !row ||
      row.ppid !== selfPid ||
      !row.startIdentity ||
      !kind ||
      registration?.kind !== kind ||
      !roleAllowed ||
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
              : kind === 'script'
                ? resolveAgentRegistration(candidate.pid)?.kind === 'script' &&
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
    if (kind === 'script') {
      try {
        opts.onScriptProcessTerminated?.(pid);
      } catch (err) {
        log.warn('script process termination hook failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const result: TerminateAgentProcessResult = { pid, kind };
    return result;
  });
}

function describeRendererProcessByPid(pid: number): string | null {
  for (const wc of webContents.getAllWebContents()) {
    try {
      if (wc.isDestroyed() || wc.getOSProcessId() !== pid) continue;
      const title = wc.getTitle();
      if (title) return title;
      const url = wc.getURL();
      if (url) {
        try {
          return new URL(url).host || null;
        } catch {
          return null;
        }
      }
      return null;
    } catch {
    }
  }
  return null;
}

export function _resetProcessMonitorIpcForTests(): void {
  registered = false;
  ipcMain.removeHandler(PROCESS_MONITOR_SUBSCRIBE_CHANNEL);
  ipcMain.removeHandler(PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL);
  ipcMain.removeHandler(PROCESS_MONITOR_TERMINATE_CHANNEL);
}
