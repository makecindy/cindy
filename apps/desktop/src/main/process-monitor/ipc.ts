import type { ListLocalAgentProcesses } from './localWindowsAgent.js';
import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { BrowserWindow, app, ipcMain, webContents, type WebContents } from 'electron';

import {
  PROCESS_MONITOR_SAMPLE_CHANNEL,
  PROCESS_MONITOR_SUBSCRIBE_CHANNEL,
  PROCESS_MONITOR_TERMINATE_CHANNEL,
  PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL,
  type ProcessMonitorSample,
} from '../../shared/processMonitor.js';
import { engineRoot } from '../agent-binaries/managed-root.js';
import { registerUserDataMarkers } from '../agent-process-priority.js';
import {
  killPinnedWindowsProcessTree,
  killPinnedWindowsProcessTreeAsync,
  killProcessTree,
  type PinnedWindowsKillResult,
} from '../claude-orphan-reaper.js';
import { createLogger } from '../logger';
import {
  assertTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../security/trustedAppRenderer.js';
import {
  classifyMonitoredAgentCommandLine,
  isElectronNodeUtilityCommandLine,
  registerEngineRootMarkers,
  registerPiUserDataMarkers,
  scanOsProcesses,
  scanOsProcessesSync,
  type MonitoredAgentKind,
  type OsProcessSnapshot,
} from './agent-scan.js';
import {
  resolveAgentProcessRegistration,
  type AgentProcessRegistration,
  type RegisteredProcessIdentity,
} from './codex-process-registry.js';
import { createAgentProcessTermination, createAsyncWindowsAgentProcessTermination } from './terminateAgentCore.js';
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
  listLocalAgentProcesses?: ListLocalAgentProcesses;
  sampler?: ProcessMonitorSampler;
  scanOsProcessesSync?: () => OsProcessSnapshot;
  scanOsProcesses?: () => Promise<OsProcessSnapshot>;
  resolveSessionLabel?: (sessionId: string) => Promise<string | null> | string | null;
  allowsSampling?: (sender: WebContents) => boolean;
  classify?: (cmdLineLower: string) => MonitoredAgentKind | null;
  isAcpHarnessCommandLine?: (cmdLineLower: string) => boolean;
  resolveAgentProcessRegistration?: (pid: number) => AgentProcessRegistration | null;
  killProcessTree?: (
    pid: number,
    childrenByParent: Map<number, number[]>,
    original?: RegisteredProcessIdentity,
  ) => boolean | PinnedWindowsKillResult;
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
  platform?: NodeJS.Platform;
  selfPid?: number;
  sampleIntervalMs?: number;
  log?: IpcLogger;
}

let registered = false;
let resetRegisteredState: (() => void) | null = null;

function isMainFrameCrossDocumentNavigation(
  detailsOrEvent: unknown,
  isInPlace?: unknown,
  isMainFrame?: unknown,
): boolean {
  const details =
    detailsOrEvent && typeof detailsOrEvent === 'object'
      ? (detailsOrEvent as { isMainFrame?: unknown; isSameDocument?: unknown })
      : null;
  const mainFrame =
    typeof details?.isMainFrame === 'boolean' ? details.isMainFrame : isMainFrame === true;
  const sameDocument =
    typeof details?.isSameDocument === 'boolean' ? details.isSameDocument : isInPlace === true;
  return mainFrame && !sameDocument;
}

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
  const platform = opts.platform ?? process.platform;
  const listLocalAgentProcesses = platform === 'win32' ? opts.listLocalAgentProcesses : undefined;
  const killTree: NonNullable<ProcessMonitorIpcOptions['killProcessTree']> =
    opts.killProcessTree ??
    ((pid, childrenByParent, original) =>
      platform === 'win32' && original
        ? killPinnedWindowsProcessTree(pid, original)
        : killProcessTree(pid, childrenByParent, original));
  const signalProcess =
    opts.signalProcess ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(pid, signal);
    });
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
      try {
        registerEngineRootMarkers(engineRoot());
      } catch {
        registerEngineRootMarkers('');
      }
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
      listLocalAgentProcesses,
      isAcpHarnessCommandLine: isAcpHarnessCmd,
      resolveAgentProcessRegistration: resolveAgentRegistration,
      resolveSessionLabel: opts.resolveSessionLabel,
      selfPid,
      log,
      deferOsScan: platform === 'win32',
    });

  const subscribers = new Set<WebContents>();
  const lifecycleDisposers = new WeakMap<WebContents, () => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let sampling = false;

  function attachSubscriberLifecycle(wc: WebContents): () => void {
    const drop = () => dropSubscriber(wc);
    const disposers: Array<() => void> = [];
    const disposeAll = () => {
      for (const dispose of disposers.splice(0)) dispose();
    };
    try {
      disposers.push(onceWebContentsEvent(wc, 'destroyed', drop));
      disposers.push(onWebContentsEvent(wc, 'render-process-gone', drop));
      disposers.push(
        onWebContentsEvent(wc, 'did-start-navigation', (detailsOrEvent, _url, isInPlace, isMainFrame) => {
          if (isMainFrameCrossDocumentNavigation(detailsOrEvent, isInPlace, isMainFrame)) {
            drop();
          }
        }),
      );
    } catch (error) {
      disposeAll();
      throw error;
    }
    return disposeAll;
  }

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
    lifecycleDisposers.get(wc)?.();
    lifecycleDisposers.delete(wc);
    if (subscribers.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  resetRegisteredState = () => {
    for (const wc of [...subscribers]) {
      dropSubscriber(wc);
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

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
    if (wc.isDestroyed()) {
      dropSubscriber(wc);
      return;
    }
    if (!samplingAllowed(wc)) {
      log.info('process monitor subscription deferred while resource window is prewarmed', {
        source: 'resource-usage-window-prewarm',
      });
    }
    if (!subscribers.has(wc)) {
      lifecycleDisposers.set(wc, attachSubscriberLifecycle(wc));
      subscribers.add(wc);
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

  const useAsyncWindowsTerminate = platform === 'win32' && !opts.scanOsProcessesSync && !opts.killProcessTree;
  const terminate = useAsyncWindowsTerminate
    ? createAsyncWindowsAgentProcessTermination({
        listLocalAgentProcesses,
        selfPid,
        classify,
        isAcpHarnessCmd,
        resolveAgentRegistration,
        ownershipScan: sampleScan,
        killTreeAsync: (pid, original) =>
          original
            ? killPinnedWindowsProcessTreeAsync(pid, original)
            : Promise.resolve(killProcessTree(pid, new Map())),
        log,
      })
    : createAgentProcessTermination({
        listLocalAgentProcesses,
        selfPid, classify, isAcpHarnessCmd, resolveAgentRegistration, ownershipScanSync, killTree, signalProcess, platform, log,
      });
  ipcMain.handle(PROCESS_MONITOR_TERMINATE_CHANNEL, (event, rawRequest: unknown) => {
    assertTrustedAppRendererEvent(event);
    return terminate(rawRequest);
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
  resetRegisteredState?.();
  resetRegisteredState = null;
  registered = false;
  ipcMain.removeHandler(PROCESS_MONITOR_SUBSCRIBE_CHANNEL);
  ipcMain.removeHandler(PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL);
  ipcMain.removeHandler(PROCESS_MONITOR_TERMINATE_CHANNEL);
}
