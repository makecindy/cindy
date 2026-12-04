import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { acquireChromiumTrace, chromiumTraceBusy } from './chromium-trace-owner';
import { unknownWorkerResources } from '../localDb/client/workerResources.js';
import { app, BrowserWindow, contentTracing, type WebContents } from 'electron';
import { Session } from 'node:inspector';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { writeFile, copyFile, lstat, mkdtemp, rm } from 'node:fs/promises';
import { constants, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { PerformanceTraceEvent } from '../../shared/performanceTrace';
import type { TraceCapture } from './controller';
import { projectCpuProfile, projectDatabaseWorkerSample, type DatabaseWorkerSample, type CpuProfile, type TraceReport, type TraceSample } from './report';

const CHROMIUM_EXPORT_TIMEOUT_MS = 45_000;
const TRACE_BUFFER_KB = 32 * 1024;
const OTHER_PROCESS_TYPES = new Set(['Zygote', 'Sandbox helper', 'Pepper Plugin', 'Pepper Plugin Broker']);
const PROCESS_TYPES = new Set([
  'Browser',
  'Tab',
  'GPU',
  'Utility',
  ...OTHER_PROCESS_TYPES,
]);
class CaptureTimeoutError extends Error {}

// The suite overrides OS-home/TEMP for every child. Only the owned trace can
// use this short, launcher-created private directory on the host temp volume.
export function chromiumTempRoot(override = process.env.CINDY_BENCH_CHROMIUM_TEMP, argv = process.argv) {
  if (!override) return tmpdir();
  const marker = argv.find(arg => arg.startsWith('--cindy-benchmark-marker='))?.split('=')[1];
  if (!marker || !/^suite-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(marker)
    || !path.isAbsolute(override) || path.dirname(override) === override
    || !new RegExp('^cindy-trace-' + marker + '-[a-zA-Z0-9]{6}$').test(path.basename(override)))
    throw new Error('Unbound Chromium trace scratch');
  return override;
}

function bounded<T>(work: Promise<T>, ms = 10_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new CaptureTimeoutError('Profiler timed out')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function post(session: Session, method: string, params = {}): Promise<Record<string, unknown>> {
  return bounded(
    new Promise((resolve, reject) =>
      session.post(method, params, (error, value) =>
        error ? reject(error) : resolve((value ?? {}) as Record<string, unknown>),
      ),
    ),
  );
}

/** Account epoch and live transport/worker predicate are checked after every async read. */
export async function sampleCurrentDatabaseWorker(): Promise<{ sample: DatabaseWorkerSample; isCurrent(): boolean }> {
  const started = performance.now();
  const snapshot = getCurrentDbClientSnapshot();
  const sameClient = () => {
    const now = getCurrentDbClientSnapshot();
    return snapshot ? now !== null && now.client === snapshot.client && now.clientEpoch === snapshot.clientEpoch : now === null;
  };
  const unknown = (reason: 'no-worker' | 'unsupported' | 'failed' | 'stale' | 'timeout') => projectDatabaseWorkerSample({
    ...unknownWorkerResources(reason, Math.max(0, performance.now() - started)),
    ...(reason === 'timeout' ? { cpuState: 'timeout', heapState: 'timeout' } : {}),
    clientEpoch: reason === 'stale' ? null : snapshot?.clientEpoch ?? null });
  if (!snapshot?.client.sampleWorkerResources) return { sample: unknown(snapshot ? 'unsupported' : 'no-worker'), isCurrent: sameClient };
  try {
    const observation = await bounded(snapshot.client.sampleWorkerResources(), 250);
    const valid = () => sameClient() && observation.isCurrent();
    return { sample: valid() ? projectDatabaseWorkerSample({ ...observation.data, clientEpoch: snapshot.clientEpoch })
      : unknown('stale'), isCurrent: valid };
  } catch (error) {
    return { sample: unknown(!sameClient() ? 'stale' : error instanceof CaptureTimeoutError ? 'timeout' : 'failed'), isCurrent: sameClient };
  }
}

export async function beginNativeTrace({
  dir,
  source,
  startedAt,
  isCurrent,
  onSample,
  onEvent,
  onStop,
}: {
  dir: string;
  source: WebContents;
  startedAt: number;
  isCurrent(): boolean;
  onSample(sample: TraceSample): void;
  onEvent(events: PerformanceTraceEvent[]): void;
  onStop(): Promise<void>;
}): Promise<TraceCapture> {
  const sender = source;
  const window = BrowserWindow.fromWebContents(sender);
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error('Recording session changed');
  };
  assertCurrent();
  const inspector = new Session();
  let mainStarted = false,
    rendererStarted = false,
    attached = false,
    traceStarted = false;
  let mainOffset = 0,
    rendererOffset = 0;
  let partial = false;
  const profiles: TraceReport['profiles'] = [];
  try {
    inspector.connect();
    await post(inspector, 'Profiler.enable');
    assertCurrent();
    await post(inspector, 'Profiler.setSamplingInterval', { interval: 4000 });
    assertCurrent();
    mainOffset = Date.now() - startedAt;
    await post(inspector, 'Profiler.start');
    mainStarted = true;
  } catch {
    partial = true;
    inspector.disconnect();
  }
  try {
    assertCurrent();
    // Never steal an existing debugger/DevTools connection.
    if (sender.debugger.isAttached()) throw new Error('Debugger already attached');
    sender.debugger.attach('1.3');
    attached = true;
    await bounded(sender.debugger.sendCommand('Profiler.enable'));
    assertCurrent();
    await bounded(sender.debugger.sendCommand('Profiler.setSamplingInterval', { interval: 4000 }));
    assertCurrent();
    rendererOffset = Date.now() - startedAt;
    await bounded(sender.debugger.sendCommand('Profiler.start'));
    rendererStarted = true;
  } catch {
    partial = true;
  }
  const previousTraceBusy = chromiumTraceBusy();
  let releaseTrace: (() => void) | null = null;
  let startPending = false;
  let scratch: string | undefined;
  const cleanScratch = () => scratch ? rm(scratch, {recursive:true, force:true, maxRetries:3}).catch(() => {}) : Promise.resolve();
  try {
    assertCurrent();
    if (previousTraceBusy) throw new Error('Previous Chromium trace is still saving');
    releaseTrace = acquireChromiumTrace();
    if (!releaseTrace) throw new Error('Chromium trace is already owned');
    const scratchRoot = chromiumTempRoot();
    if (!(await lstat(scratchRoot)).isDirectory()) throw new Error('Invalid Chromium trace scratch');
    scratch = await mkdtemp(path.join(scratchRoot, 'cindy-record-'));
    assertCurrent();
    const starting = contentTracing.startRecording({
      recording_mode: 'record-until-full',
      trace_buffer_size_in_kb: TRACE_BUFFER_KB,
      included_categories: [
        'devtools.timeline',
        'v8',
        'latencyInfo',
        'blink.user_timing',
        'disabled-by-default-v8.cpu_profiler',
      ],
    });
    startPending = true;
    try {
      await bounded(starting);
    } catch (error) {
      // A late start must not leave tracing active forever or stop a newer recording.
      void starting
        .then(() => contentTracing.stopRecording(path.toNamespacedPath(path.join(scratch!, 'trace.json'))))
        .catch(() => {})
        .finally(() => {
          releaseTrace?.();
          void cleanScratch();
        });
      throw error;
    }
    traceStarted = true;
  } catch {
    partial = true;
    if (!previousTraceBusy && !startPending) { releaseTrace?.(); await cleanScratch(); }
  }
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  let chromium: NonNullable<TraceReport['chromium']> = { durationMs: 0, stopReason: 'unavailable' };
  let chromiumStop: Promise<void> | undefined;
  let discardTrace = false;
  // A full Chromium buffer ends only this evidence source. Keep OTel, CPU profiles,
  // input events and process samples alive for the rest of the recording.
  const stopChromium = (reason: 'buffer-full' | 'recording-ended') => {
    if (chromiumStop) return chromiumStop;
    if (!traceStarted) return Promise.resolve();
    chromium = { ...chromium, durationMs: Date.now() - startedAt, stopReason: reason };
    if (reason === 'buffer-full') partial = true;
    const started = performance.now();
    // Keep the temporary basename shorter than the final one on Windows.
    const staging = path.join(dir, randomBytes(6).toString('hex')+'.part');
    const sourceFile = path.join(scratch!, 'trace.json');
    const nativeSource = path.toNamespacedPath(sourceFile);
    const target = path.join(dir, 'chromium-trace.json');
    const clean = () => rm(staging, { force: true }).catch(() => {});
    // Release the process-wide tracing lock only after Electron has settled,
    // even when the caller has already timed out. A late acknowledgement
    // never gets a continuation that can publish the artifact.
    let expired = false;
    let stage: 'native-flush' | 'copy' | 'publish' = 'native-flush';
    let nativeFlushMs: number | undefined, copyMs: number | undefined;
    const deadline = () => expired || performance.now() - started >= CHROMIUM_EXPORT_TIMEOUT_MS;
    const native = Promise.resolve().then(() => contentTracing.stopRecording(nativeSource))
      .finally(() => { releaseTrace?.(); });
    const staged = native.then(async file => {
      nativeFlushMs = performance.now() - started;
      if (!path.isAbsolute(file) || path.relative(nativeSource, path.toNamespacedPath(file))) {
        throw new Error('Unexpected trace destination');
      }
      const info = await lstat(sourceFile);
      if (!info.isFile() || info.size <= 0) throw new Error('Empty or invalid trace output');
      if (deadline()) throw new CaptureTimeoutError();
      if (discardTrace || !isCurrent()) throw new Error('Recording session changed');
      stage = 'copy';
      const copyStarted = performance.now();
      await copyFile(sourceFile, staging, constants.COPYFILE_EXCL);
      const copied = await lstat(staging);
      if (!copied.isFile() || copied.size !== info.size) throw new Error('Incomplete trace copy');
      copyMs = performance.now() - copyStarted;
      stage = 'publish';
      return info.size;
    });
    chromiumStop = (async () => {
      try {
        const bytes = await bounded(staged, CHROMIUM_EXPORT_TIMEOUT_MS);
        if (discardTrace || !isCurrent()) {
          chromium.exportStatus = 'discarded';
          partial = true;
          return;
        }
        if (deadline()) throw new CaptureTimeoutError();
        // Only the same-directory metadata commit is synchronous: no timeout
        // or owner change may interleave between the last check and publication.
        renameSync(staging, target);
        chromium.exportStatus = 'published';
        chromium.artifactBytes = bytes;
      } catch (error) {
        partial = true;
        chromium.exportStatus = discardTrace || !isCurrent() ? 'discarded'
          : error instanceof CaptureTimeoutError ? 'timed-out' : 'failed';
        expired = error instanceof CaptureTimeoutError;
      } finally {
        chromium.exportDurationMs = Math.max(0, performance.now() - started);
        chromium.exportStage = stage;
        if (nativeFlushMs !== undefined) chromium.nativeFlushMs = nativeFlushMs;
        if (copyMs !== undefined) chromium.copyMs = copyMs;
        // An overdue native writer or kernel copy may still own a handle. Only
        // this recording's private source and unpublished staging can be removed.
        const cleanup = async () => {
          await cleanScratch();
          if (chromium.exportStatus !== 'published') await clean();
        };
        if (expired) void staged.then(cleanup, cleanup);
        else await cleanup();
      }
    })();
    return chromiumStop;
  };
  loopDelay.enable();
  let capacityPending = false;
  let stopped = false;
  let resourcePending = false;
  const resourceCapture = { attempted: 0, sampled: 0, failed: 0, skippedBusy: 0, droppedProcesses: 0, inFlightAtStop: 0 };
  const resourceGap = (status: 'failed' | 'skipped-busy') => {
    partial = true;
    if (status === 'failed') resourceCapture.failed++; else resourceCapture.skippedBusy++;
    if (!stopped && isCurrent() && !sender.isDestroyed()) onSample({
      at: Date.now(), loopDelayMs: Math.max(0, loopDelay.max / 1e6 - 20), processes: [], resourceQuality: { status, droppedProcesses: 0 },
    });
  };
  const interval = setInterval(() => {
    if (stopped) return;
    if (!isCurrent() || sender.isDestroyed()) {
      void onStop();
      return;
    }
    resourceCapture.attempted++;
    if (!resourcePending) {
      resourcePending = true;
      void (async () => {
        try {
          const at = Date.now();
          const metrics = app.getAppMetrics();
          const droppedProcesses = Math.max(0, metrics.length - 64);
          resourceCapture.droppedProcesses += droppedProcesses;
          partial ||= droppedProcesses > 0;
          const sample: TraceSample = {
            at, loopDelayMs: Math.max(0, loopDelay.max / 1e6 - 20),
            resourceQuality: { status: 'sampled', droppedProcesses },
            processes: metrics.slice(0, 64).map(metric => ({
              pid: metric.pid, type: PROCESS_TYPES.has(metric.type) ? metric.type : 'Other',
              ...(OTHER_PROCESS_TYPES.has(metric.type) && Number.isFinite(metric.creationTime) && metric.creationTime > 0
                ? { createdAt: metric.creationTime } : {}),
              cpu: metric.cpu.percentCPUUsage, memoryKB: metric.memory.workingSetSize,
            })),
          };
          const observation = await sampleCurrentDatabaseWorker();
          let databaseWorker: DatabaseWorkerSample;
          try {
            databaseWorker = observation.isCurrent() ? observation.sample
              : projectDatabaseWorkerSample({ ...unknownWorkerResources('stale', observation.sample.samplingWallMs), clientEpoch: null });
          } catch {
            databaseWorker = projectDatabaseWorkerSample({ ...unknownWorkerResources('failed', observation.sample.samplingWallMs), clientEpoch: null });
          }
          // stop/discard/owner invalidation can win while optional diagnostics are pending.
          if (!stopped && isCurrent() && !sender.isDestroyed()) {
            onSample({ ...sample, databaseWorker }); resourceCapture.sampled++;
          }
        } catch { resourceGap('failed'); }
        finally { resourcePending = false; }
      })();
    } else resourceGap('skipped-busy');
    loopDelay.reset();
    if (traceStarted && !chromiumStop && !capacityPending) {
      capacityPending = true;
      void contentTracing
        .getTraceBufferUsage()
        .then(({ percentage }) => {
          if (stopped || !isCurrent()) return;
          chromium.bufferUsage = percentage;
          if (percentage >= 0.95) void stopChromium('buffer-full');
        })
        .catch(() => {
          if (!stopped && isCurrent()) partial = true;
        })
        .finally(() => {
          capacityPending = false;
        });
    }
  }, 1000);
  interval.unref();
  const onDestroyed = () => {
    void onStop();
  };
  sender.once('destroyed', onDestroyed);
  const onMinimize = () =>
    onEvent([{ at: Date.now(), kind: 'visibility', label: 'minimized', durationMs: 0 }]);
  const onRestore = () =>
    onEvent([{ at: Date.now(), kind: 'visibility', label: 'restored', durationMs: 0 }]);
  window?.on('minimize', onMinimize);
  window?.on('restore', onRestore);
  let stopping: ReturnType<typeof finishStop> | undefined;
  return {
    stop: ({ discard } = { discard: false }) => {
      discardTrace ||= discard;
      return stopping ??= finishStop();
    },
  };
  async function finishStop() {
    stopped = true;
    if (resourcePending) { resourceCapture.inFlightAtStop = 1; partial = true; }
    clearInterval(interval);
    loopDelay.disable();
    sender.removeListener('destroyed', onDestroyed);
    window?.removeListener('minimize', onMinimize);
    window?.removeListener('restore', onRestore);
    const collect = async (
      process: 'main' | 'renderer',
      offsetMs: number,
      get: () => Promise<Record<string, unknown>>,
    ) => {
      try {
        const result = await get();
        if (discardTrace || !isCurrent()) return;
        const profile = result.profile as CpuProfile;
        await writeFile(path.join(dir, `${process}.cpuprofile`), JSON.stringify(profile), {
          mode: 0o600,
        });
        if (!isCurrent()) return;
        const projected = projectCpuProfile(
          profile,
          app.getAppPath(),
          MAIN_WINDOW_VITE_DEV_SERVER_URL
            ? new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).origin
            : undefined,
        );
        partial ||= projected.truncated === true;
        profiles.push({ process, offsetMs, profile: projected });
      } catch {
        partial = true;
      }
    };
    await Promise.all([
      mainStarted
        ? collect('main', mainOffset, () => post(inspector, 'Profiler.stop')).finally(() =>
            inspector.disconnect(),
          )
        : Promise.resolve(),
      rendererStarted
        ? collect('renderer', rendererOffset, () =>
            bounded(sender.debugger.sendCommand('Profiler.stop')),
          )
        : Promise.resolve(),
      stopChromium('recording-ended'),
    ]);
    try {
      if (attached && !sender.isDestroyed() && sender.debugger.isAttached())
        sender.debugger.detach();
    } catch {
      partial = true;
    }
    if (discardTrace || !isCurrent()) {
      profiles.length = 0;
      if (chromium.exportStatus) {
        chromium.exportStatus = 'discarded';
        delete chromium.artifactBytes;
        partial = true;
      }
      await Promise.all(
        ['main.cpuprofile', 'renderer.cpuprofile', 'chromium-trace.json'].map((name) =>
          rm(path.join(dir, name), { force: true }),
        ),
      );
    }
    return { profiles, partial, chromium, resourceCapture: { ...resourceCapture } };
  }
}
