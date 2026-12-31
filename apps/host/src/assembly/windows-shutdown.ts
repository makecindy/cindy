import { createRequire } from 'node:module';
import type { HostStopOwner } from '../agent/hostStopCore.js';
import {
  createWindowsShutdownCoordinator,
  parseWindowsShutdownSignal,
  type WindowsShutdownCommitGuard,
  type WindowsShutdownCoordinator,
  type WindowsShutdownDispatchResult,
} from '../agent/windowsShutdownLifecycleCore.js';
import { assembleHostStop, finishHostStop } from './host-stop.js';

export const WINDOWS_SHUTDOWN_REQUIRED_NATIVE_EXPORTS = Object.freeze(['createShutdownWatcher'] as const);

export const WINDOWS_SHUTDOWN_MISSING_NATIVE_SPEC = Object.freeze([
  'In-process Win32 hidden top-level HWND (non-HWND_MESSAGE) on dedicated OS thread inside existing directory_pin.node (user32.lib already linked)',
  'ShutdownBlockReasonCreate / ShutdownBlockReasonDestroy around WM_QUERYENDSESSION and WM_ENDSESSION(TRUE)',
  'Synchronous WndProc wait on WM_ENDSESSION(TRUE) bridged via napi_threadsafe_function until Host drain completes or drainTimeoutMs expires',
  'Distinct WM_ENDSESSION(FALSE) cancel forwarding and real Windows session-end verification on signed build',
] as const);

export const DEFAULT_WINDOWS_SHUTDOWN_DRAIN_TIMEOUT_MS = 4_000;
export const WINDOWS_SHUTDOWN_REQUEST_GRACE_MS = 1_500;
export const WINDOWS_SHUTDOWN_NATIVE_WATCHER_ENV = 'CINDY_HOST_ENABLE_WINDOWS_SHUTDOWN_WATCHER';

const WINDOWS_SHUTDOWN_OWNER: HostStopOwner = Object.freeze({
  source: 'windows-shutdown',
  intent: null,
  handoff: false,
});
const WINDOWS_SHUTDOWN_PREEMPTED_CODE = 'WINDOWS_SHUTDOWN_PREEMPTED';

export interface WindowsNativeShutdownWatcher {
  close(): void;
}

export interface WindowsNativeShutdownAddon {
  createShutdownWatcher(options: {
    readonly blockReason: string;
    onEvent(raw: unknown): Promise<WindowsShutdownDispatchResult> | WindowsShutdownDispatchResult;
  }): WindowsNativeShutdownWatcher;
}

export type WindowsNativeShutdownCapability =
  | {
    readonly available: false;
    readonly reason: 'non-win32';
    readonly platform: string;
    readonly missingNativeSpec: readonly string[];
  }
  | {
    readonly available: false;
    readonly reason: 'addon-missing-or-unreadable';
    readonly binaryPath: string;
    readonly error: string;
    readonly missingNativeSpec: readonly string[];
  }
  | {
    readonly available: false;
    readonly reason: 'native-export-missing';
    readonly binaryPath: string;
    readonly presentExports: readonly string[];
    readonly missingExports: readonly string[];
    readonly missingNativeSpec: readonly string[];
  }
  | {
    readonly available: true;
    readonly binaryPath: string;
    readonly createShutdownWatcher: WindowsNativeShutdownAddon['createShutdownWatcher'];
  };

export interface WindowsShutdownEventSource {
  subscribe(onEvent: (raw: unknown) => Promise<WindowsShutdownDispatchResult>): () => void;
}

export interface WindowsShutdownIpcChannel {
  on(event: 'message', listener: (message: unknown) => void): this;
  on(event: 'disconnect', listener: () => void): this;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  off(event: 'message', listener: (message: unknown) => void): this;
  off(event: 'disconnect', listener: () => void): this;
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  off(event: 'error', listener: (error: Error) => void): this;
  send?(message: unknown, callback?: (error: Error | null) => void): boolean;
  readonly connected?: boolean;
}

export function probeWindowsNativeShutdownCapability(options?: {
  readonly platform?: NodeJS.Platform;
  readonly binaryPath?: string;
  readonly loadAddon?: (binaryPath: string) => Record<string, unknown>;
}): WindowsNativeShutdownCapability {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'win32') {
    return { available: false, reason: 'non-win32', platform, missingNativeSpec: WINDOWS_SHUTDOWN_MISSING_NATIVE_SPEC };
  }
  const binaryPath = options?.binaryPath?.trim() ?? '';
  if (!binaryPath) {
    return { available: false, reason: 'addon-missing-or-unreadable', binaryPath: '', error: 'directoryPinBinary path is empty', missingNativeSpec: WINDOWS_SHUTDOWN_MISSING_NATIVE_SPEC };
  }
  let loaded: Record<string, unknown>;
  try {
    const loader = options?.loadAddon ?? ((target: string) => createRequire(import.meta.url)(target) as Record<string, unknown>);
    loaded = loader(binaryPath);
  } catch (error) {
    return { available: false, reason: 'addon-missing-or-unreadable', binaryPath, error: error instanceof Error ? error.message : String(error), missingNativeSpec: WINDOWS_SHUTDOWN_MISSING_NATIVE_SPEC };
  }
  const presentExports = loaded && typeof loaded === 'object' ? Object.keys(loaded).sort() : [];
  const missingExports = WINDOWS_SHUTDOWN_REQUIRED_NATIVE_EXPORTS.filter(name => typeof loaded?.[name] !== 'function');
  if (missingExports.length > 0) {
    return { available: false, reason: 'native-export-missing', binaryPath, presentExports, missingExports, missingNativeSpec: WINDOWS_SHUTDOWN_MISSING_NATIVE_SPEC };
  }
  return { available: true, binaryPath, createShutdownWatcher: loaded.createShutdownWatcher as WindowsNativeShutdownAddon['createShutdownWatcher'] };
}

export function createIpcWindowsShutdownSource(
  channel: WindowsShutdownIpcChannel,
  options?: { readonly onAckError?: (error: unknown) => void },
): WindowsShutdownEventSource {
  return {
    subscribe(onEvent) {
      let accepting = true;
      let chain = Promise.resolve();
      const reportAckError = (error: unknown) => {
        try {
          options?.onAckError?.(error);
        } catch {}
      };
      const sendAck = (replyId: string, result: WindowsShutdownDispatchResult) => {
        if (!channel.send || channel.connected === false) return;
        try {
          channel.send({ type: 'ack', replyId, result }, error => {
            if (error) reportAckError(error);
          });
        } catch (error) {
          reportAckError(error);
        }
      };
      const enqueue = (raw: unknown, replyId?: string) => {
        if (!accepting) return;
        chain = chain.then(async () => {
          if (!accepting) return;
          const result = await onEvent(raw);
          if (replyId) sendAck(replyId, result);
        }).catch(() => {});
      };
      const dispatchImmediate = (raw: unknown, replyId?: string) => {
        if (!accepting) return;
        let pending: Promise<WindowsShutdownDispatchResult>;
        try {
          pending = Promise.resolve(onEvent(raw));
        } catch {
          return;
        }
        void pending.then(
          result => {
            if (replyId) sendAck(replyId, result);
          },
          () => {},
        );
      };
      const onMessage = (message: unknown) => {
        if (!accepting) return;
        if (message && typeof message === 'object' && !Array.isArray(message)) {
          const rec = message as Record<string, unknown>;
          const replyId = typeof rec.replyId === 'string' && rec.replyId.trim() ? rec.replyId : undefined;
          const parsed = parseWindowsShutdownSignal(message);
          if (parsed && (parsed.type === 'source-error' || parsed.type === 'source-closed')) {
            dispatchImmediate(message, replyId);
            return;
          }
          enqueue(message, replyId);
          return;
        }
        enqueue(message);
      };
      const onDisconnect = () => { dispatchImmediate({ type: 'source-closed' }); };
      const onExit = () => { dispatchImmediate({ type: 'source-closed' }); };
      const onError = (error: Error) => {
        dispatchImmediate({ type: 'source-error', code: 'ipc-error', detail: error.message.slice(0, 256) });
      };
      channel.on('message', onMessage);
      channel.on('disconnect', onDisconnect);
      channel.on('exit', onExit);
      channel.on('error', onError);
      return () => {
        if (!accepting) return;
        accepting = false;
        channel.off('message', onMessage);
        channel.off('disconnect', onDisconnect);
        channel.off('exit', onExit);
        channel.off('error', onError);
      };
    },
  };
}

export interface HostShutdownControllerOptions {
  readonly drainTimeoutMs?: number;
  readonly now?: () => number;
  readonly scheduleTimeout?: (onTimeout: () => void, ms: number) => () => void;
  readonly enableNativeWatcher?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly directoryPinBinary?: string;
  readonly blockReason?: string;
  readonly loadAddon?: (binaryPath: string) => Record<string, unknown>;
  readonly source?: WindowsShutdownEventSource;
  readonly shouldAllowEndSession?: (queryId: string) => boolean;
  isBarrierCurrent(): boolean;
  drainHost(): Promise<void>;
  recordCleanExit(guard: WindowsShutdownCommitGuard): Promise<void> | void;
  closeHost(): Promise<void> | void;
  onError?(error: unknown): void;
}

export interface HostShutdownAttachment {
  readonly mode: 'disabled' | 'injected-source' | 'native-addon' | 'unavailable';
  readonly capability: WindowsNativeShutdownCapability | null;
  readonly coordinator: WindowsShutdownCoordinator;
  requestStop(): Promise<void>;
  canRecordCleanExitForHostStop(): boolean;
  replaceSource(nextSource: WindowsShutdownEventSource): boolean;
  dispose(): void;
}

export function attachHostWindowsShutdown(options: HostShutdownControllerOptions): HostShutdownAttachment {
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_WINDOWS_SHUTDOWN_DRAIN_TIMEOUT_MS;
  let drainFlight: Promise<void> | undefined;
  let drainSettled = false;
  let stopDrainTimedOut = false;
  let stopFlight: Promise<void> | undefined;
  let activeConfirmFlight: Promise<WindowsShutdownDispatchResult> | undefined;
  let cleanAttempted = false;
  let recordCleanFlight: Promise<void> | undefined;
  let recordCleanSettled = true;
  let closeFlight: Promise<void> | undefined;
  let closeRequested = false;
  let disposed = false;
  let failureReported = false;
  let activeDetach: (() => void) | undefined;
  let activeGeneration = 1;

  const reportErrorOnce = (error: unknown): void => {
    if (failureReported) return;
    failureReported = true;
    options.onError?.(error);
  };

  const detachCurrentSource = (): void => {
    const detach = activeDetach;
    activeDetach = undefined;
    if (detach) {
      try { detach(); } catch {}
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    activeGeneration++;
    detachCurrentSource();
  };

  const runCloseOnce = (): Promise<void> => {
    closeFlight ??= (async () => {
      dispose();
      await options.closeHost();
    })();
    return closeFlight;
  };

  const hasPendingShutdownWork = (): boolean =>
    (drainFlight !== undefined && !drainSettled) || (recordCleanFlight !== undefined && !recordCleanSettled);

  const closeOrDeferUntilDrainSettled = async (): Promise<void> => {
    dispose();
    closeRequested = true;
    if (hasPendingShutdownWork()) return;
    await runCloseOnce();
  };

  const drainPendingError = (reason?: string | null): Error =>
    new Error(`WINDOWS_SHUTDOWN_DRAIN_PENDING:${reason ?? coordinator.lifecycle.failureReason() ?? 'drain-timeout'}`);

  const runDrainOnce = (): Promise<void> => {
    if (!drainFlight) {
      drainFlight = Promise.resolve()
        .then(() => options.drainHost())
        .then(
          () => {
            drainSettled = true;
            if (closeRequested && (!recordCleanFlight || recordCleanSettled)) void runCloseOnce().catch(reportErrorOnce);
          },
          error => {
            drainSettled = true;
            if (closeRequested && (!recordCleanFlight || recordCleanSettled)) void runCloseOnce().catch(reportErrorOnce);
            throw error;
          },
        );
      void drainFlight.catch(() => {});
    }
    return drainFlight;
  };

  const waitForDrainBounded = async (): Promise<'settled' | 'timed-out'> => {
    const flight = runDrainOnce();
    if (drainSettled) {
      await flight;
      return 'settled';
    }
    let cancelTimer: (() => void) | undefined;
    const outcome = await new Promise<'settled' | 'timed-out' | { readonly error: unknown }>(resolve => {
      cancelTimer = options.scheduleTimeout
        ? options.scheduleTimeout(() => resolve('timed-out'), drainTimeoutMs)
        : (() => {
          const timer = setTimeout(() => resolve('timed-out'), drainTimeoutMs);
          return () => clearTimeout(timer);
        })();
      flight.then(
        () => resolve('settled'),
        error => resolve({ error }),
      );
    });
    const cancel = cancelTimer;
    cancelTimer = undefined;
    cancel?.();
    if (outcome === 'timed-out') {
      if (drainSettled) {
        await flight;
        return 'settled';
      }
      return 'timed-out';
    }
    if (outcome !== 'settled') {
      throw outcome.error;
    }
    return 'settled';
  };

  const runRecordCleanOnce = async (guard: WindowsShutdownCommitGuard): Promise<void> => {
    guard.assertCanPublish();
    if (cleanAttempted) return;
    cleanAttempted = true;
    recordCleanSettled = false;
    const flight = Promise.resolve()
      .then(() => options.recordCleanExit(guard))
      .finally(() => {
        recordCleanSettled = true;
        if (closeRequested && (!drainFlight || drainSettled)) {
          void runCloseOnce().catch(reportErrorOnce);
        }
      });
    recordCleanFlight = flight;
    await flight;
  };

  const coordinator = createWindowsShutdownCoordinator({
    drainTimeoutMs,
    now: options.now,
    scheduleTimeout: options.scheduleTimeout,
    isBarrierCurrent: () => options.isBarrierCurrent(),
    shouldAllowEndSession: options.shouldAllowEndSession,
    drainAndShutdown: runDrainOnce,
    recordCleanExit: runRecordCleanOnce,
  });

  const handleSignalForGeneration = (boundGeneration: number) =>
    async (raw: unknown): Promise<WindowsShutdownDispatchResult> => {
      if (disposed || boundGeneration !== activeGeneration) {
        return {
          accepted: false,
          allowShutdown: false,
          blockReasonRequired: false,
          cleanExitRecorded: coordinator.lifecycle.cleanExitRecorded(),
          phase: coordinator.lifecycle.phase(),
          failureReason: 'invalid-event',
        };
      }
      const wasDraining = coordinator.lifecycle.phase() === 'draining';
      const flight = coordinator.dispatch(raw, boundGeneration);
      const startedDrain = !wasDraining && coordinator.lifecycle.phase() === 'draining';
      if (startedDrain) {
        activeConfirmFlight = flight;
      }
      const result = await flight;
      if (startedDrain && activeConfirmFlight === flight) {
        activeConfirmFlight = undefined;
      }
      if (result.phase === 'failed') {
        reportErrorOnce(new Error(`Windows shutdown failed (${result.failureReason ?? 'unknown'})`));
        await closeOrDeferUntilDrainSettled();
      } else if (result.phase === 'drained') {
        await runCloseOnce();
      }
      return result;
    };

  const requestStop = (): Promise<void> => {
    if (stopFlight) return stopFlight;
    if (!activeConfirmFlight && hasPendingShutdownWork()) {
      dispose();
      closeRequested = true;
      const err = drainPendingError(stopDrainTimedOut ? 'drain-timeout' : coordinator.lifecycle.failureReason());
      reportErrorOnce(err);
      return Promise.reject(err);
    }
    let pendingStop: Promise<void> | undefined;
    pendingStop = (async () => {
      if (activeConfirmFlight) {
        let confirmFailure: string | null | undefined;
        try {
          const result = await activeConfirmFlight;
          confirmFailure = result.failureReason;
        } catch (error) {
          reportErrorOnce(error);
          if (hasPendingShutdownWork()) {
            dispose();
            closeRequested = true;
            if (stopFlight === pendingStop) stopFlight = undefined;
            throw error;
          }
          await runCloseOnce();
          return;
        }
        if (hasPendingShutdownWork()) {
          dispose();
          closeRequested = true;
          const err = drainPendingError(confirmFailure);
          reportErrorOnce(err);
          if (stopFlight === pendingStop) stopFlight = undefined;
          throw err;
        }
        await runCloseOnce();
        return;
      }
      dispose();
      const phase = coordinator.lifecycle.phase();
      if (phase === 'drained' || phase === 'failed' || stopDrainTimedOut) {
        await runCloseOnce();
        return;
      }
      try {
        const drainOutcome = await waitForDrainBounded();
        if (drainOutcome === 'timed-out') {
          stopDrainTimedOut = true;
          closeRequested = true;
          const err = drainPendingError('drain-timeout');
          reportErrorOnce(err);
          if (stopFlight === pendingStop) stopFlight = undefined;
          throw err;
        }
        const postPhase = coordinator.lifecycle.phase();
        if (postPhase !== 'drained' && postPhase !== 'failed' && !stopDrainTimedOut && coordinator.shouldAllowCleanExitForHostStop()) {
          await runRecordCleanOnce(coordinator.createHostStopCommitGuard());
        }
      } catch (error) {
        reportErrorOnce(error);
        if (hasPendingShutdownWork()) {
          closeRequested = true;
          if (stopFlight === pendingStop) stopFlight = undefined;
          throw error;
        }
      }
      await runCloseOnce();
    })();
    stopFlight = pendingStop;
    return pendingStop;
  };

  const bindSource = (source: WindowsShutdownEventSource, generation: number): void => {
    activeGeneration = generation;
    activeDetach = source.subscribe(handleSignalForGeneration(generation));
  };

  let mode: HostShutdownAttachment['mode'] = 'disabled';
  let capability: WindowsNativeShutdownCapability | null = null;

  if (options.source) {
    mode = 'injected-source';
    bindSource(options.source, coordinator.lifecycle.sourceGeneration());
  } else if (options.enableNativeWatcher === true) {
    capability = probeWindowsNativeShutdownCapability({
      platform: options.platform,
      binaryPath: options.directoryPinBinary,
      loadAddon: options.loadAddon,
    });
    if (capability.available) {
      try {
        const gen = coordinator.lifecycle.sourceGeneration();
        const watcher = capability.createShutdownWatcher({
          blockReason: options.blockReason ?? 'Saving Cindy Host profile state before Windows shutdown',
          onEvent: handleSignalForGeneration(gen),
        });
        activeGeneration = gen;
        activeDetach = () => watcher.close();
        mode = 'native-addon';
      } catch {
        mode = 'unavailable';
      }
    } else {
      mode = 'unavailable';
    }
  }

  const replaceSource = (nextSource: WindowsShutdownEventSource): boolean => {
    if (disposed || stopFlight !== undefined || closeRequested || drainFlight !== undefined) return false;
    const nextGen = coordinator.lifecycle.rearmSourceGeneration();
    if (nextGen === null) return false;
    activeGeneration = nextGen;
    detachCurrentSource();
    try {
      bindSource(nextSource, nextGen);
      mode = 'injected-source';
      return true;
    } catch {
      coordinator.lifecycle.onSourceLost('source-replace-failed', nextGen);
      return false;
    }
  };

  return {
    get mode() { return mode; },
    capability,
    coordinator,
    requestStop,
    canRecordCleanExitForHostStop: () => !stopDrainTimedOut && coordinator.shouldAllowCleanExitForHostStop(),
    replaceSource,
    dispose,
  };
}

export interface ManagedHostStopOccupancy {
  readonly signal?: AbortSignal;
  finishCleanShutdown(
    removeEndpoint?: () => void,
    assertCanPublish?: () => void,
    onIntentionalBarrierRelease?: () => void,
  ): Promise<void>;
  closeAfterShutdown(release: () => void): Promise<void>;
}

export interface ManagedHostStopOptions {
  readonly directoryPinBinary?: string;
  readonly enableNativeWatcher?: boolean;
  readonly source?: WindowsShutdownEventSource;
  readonly drainTimeoutMs?: number;
  readonly now?: () => number;
  readonly scheduleTimeout?: (onTimeout: () => void, ms: number) => () => void;
  readonly profileOccupancy: ManagedHostStopOccupancy;
  removeEndpoint(): void;
  releaseService(): void;
  drain(): Promise<void>;
  onError?(error: unknown): void;
}

export function createManagedHostStop(options: ManagedHostStopOptions): (() => void) & { readonly attachment: HostShutdownAttachment } {
  const attachment = attachHostWindowsShutdown({
    directoryPinBinary: options.directoryPinBinary,
    enableNativeWatcher: options.enableNativeWatcher ?? false,
    source: options.source,
    drainTimeoutMs: options.drainTimeoutMs,
    now: options.now,
    scheduleTimeout: options.scheduleTimeout,
    isBarrierCurrent: () => !options.profileOccupancy.signal?.aborted,
    drainHost: options.drain,
    recordCleanExit: guard => options.profileOccupancy.finishCleanShutdown(
      options.removeEndpoint,
      guard.assertCanPublish,
      guard.markBarrierReleased,
    ),
    closeHost: () => options.profileOccupancy.closeAfterShutdown(options.releaseService),
    onError: options.onError ?? ((error: unknown) => {
      console.error('cindy-host shutdown failed:', error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }),
  });
  const stop = Object.assign(() => { void attachment.requestStop().catch(() => {}); }, { attachment });
  return stop;
}

export interface HostWindowsShutdownWiringOptions {
  readonly target: Parameters<typeof assembleHostStop>[1];
  readonly ownership?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly directoryPinBinary?: string;
  readonly enableNativeWatcher?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly loadAddon?: (binaryPath: string) => Record<string, unknown>;
  readonly source?: WindowsShutdownEventSource;
  readonly drainTimeoutMs?: number;
  readonly now?: () => number;
  readonly scheduleTimeout?: (onTimeout: () => void, ms: number) => () => void;
  readonly profileOccupancy: ManagedHostStopOccupancy;
  removeEndpoint(): void;
  releaseService(): void;
  runDrain(owner: HostStopOwner): Promise<void>;
  onAfterClose?(): void | Promise<void>;
  report?: { error(message: string): void; fail(): void };
}

export function wireHostWindowsShutdown(options: HostWindowsShutdownWiringOptions) {
  const report = options.report ?? {
    error: (message: string) => console.error(message),
    fail: () => { process.exitCode = 1; },
  };
  let attachment: HostShutdownAttachment | undefined;
  let windowsShutdownOwned = false;
  let preemptedByOrdinaryStop = false;
  let ordinaryStopFlight: Promise<unknown> | undefined;

  const runOrdinaryStop = (owner: HostStopOwner) => {
    attachment?.dispose();
    ordinaryStopFlight = finishHostStop(
      owner,
      {
        shutdown: () => options.runDrain(owner),
        finishClean: () => options.profileOccupancy.finishCleanShutdown(options.removeEndpoint),
        closeAfter: () => options.profileOccupancy.closeAfterShutdown(options.releaseService),
        ownershipLost: () => options.profileOccupancy.signal?.aborted === true,
        canRecordCleanExit: () => attachment ? attachment.canRecordCleanExitForHostStop() : true,
      },
      report,
    ).finally(() => {
      void options.onAfterClose?.();
    });
  };

  const hostStop = assembleHostStop(runOrdinaryStop, options.target, options.ownership);
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const watcherEnabled = !hostStop.running() && (
    options.enableNativeWatcher ?? (
      options.ownership
        ? platform === 'win32' && env[WINDOWS_SHUTDOWN_NATIVE_WATCHER_ENV] !== '0'
        : env[WINDOWS_SHUTDOWN_NATIVE_WATCHER_ENV] === '1'
    )
  );

  attachment = attachHostWindowsShutdown({
    platform: options.platform,
    directoryPinBinary: options.directoryPinBinary,
    enableNativeWatcher: watcherEnabled,
    loadAddon: options.loadAddon,
    source: hostStop.running() ? undefined : options.source,
    drainTimeoutMs: options.drainTimeoutMs,
    now: options.now,
    scheduleTimeout: options.scheduleTimeout,
    isBarrierCurrent: () => !options.profileOccupancy.signal?.aborted,
    drainHost: () => {
      if (!hostStop.beginWindowsShutdown()) {
        preemptedByOrdinaryStop = true;
        const preempted = new Error(WINDOWS_SHUTDOWN_PREEMPTED_CODE);
        preempted.name = WINDOWS_SHUTDOWN_PREEMPTED_CODE;
        return Promise.reject(preempted);
      }
      windowsShutdownOwned = true;
      return options.runDrain(WINDOWS_SHUTDOWN_OWNER);
    },
    recordCleanExit: (guard) => options.profileOccupancy.finishCleanShutdown(
      options.removeEndpoint,
      guard.assertCanPublish,
      guard.markBarrierReleased,
    ),
    closeHost: async () => {
      if (!windowsShutdownOwned) return;
      try {
        await options.profileOccupancy.closeAfterShutdown(options.releaseService);
      } finally {
        await options.onAfterClose?.();
      }
    },
    onError: (error) => {
      if (preemptedByOrdinaryStop) return;
      report.error('cindy-host shutdown failed: ' + (error instanceof Error ? error.message : String(error)));
      report.fail();
    },
  });

  return {
    claimStop: hostStop.claimStop,
    stop: hostStop.stop,
    attachment,
    ordinaryStopSettled: () => ordinaryStopFlight ?? Promise.resolve(),
  };
}
