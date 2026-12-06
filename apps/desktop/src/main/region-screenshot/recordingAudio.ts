import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { desktopCapturer, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { DesktopCaptureWindow } from '../remote-desktop/captureWindow';
import { enumerateDesktopSources } from '../remote-desktop/captureSource';
import { throwIpcError } from '../utils/ipcValidate';
import { RECORDING_AUDIO, type RecordingAudioOptions, type RecordingAudioError } from '../../shared/recordingAudio';

const hosts = new Map<number, RecordingAudioHost>();
const SAMPLE_RATE = 48_000;
const FRAMES_PER_MS = SAMPLE_RATE / 1000; // 48 stereo frames per ms.
const BYTES_PER_FRAME = 8; // Stereo float32 at 48 kHz.
const MAX_PCM_BYTES = 38400; // 100 ms, stereo float32 at 48 kHz; never retain history.
const MAX_PCM_FRAMES = MAX_PCM_BYTES / BYTES_PER_FRAME; // 4800 frames = 100 ms.
const MAX_MIX_LEAD_BYTES = 9600; // 25 ms tolerance before flushing an unmatched stream.
const MAX_MIX_LEAD_FRAMES = MAX_MIX_LEAD_BYTES / BYTES_PER_FRAME; // 1200 frames = 25 ms.
const MAX_MIX_DRIFT_FRAMES = MAX_MIX_LEAD_FRAMES; // 25 ms jitter tolerance before re-anchoring.
const PIPEWIRE_BIN = '/usr/bin/pw-record';
const PIPEWIRE_READY_TIMEOUT_MS = 5000;
let registered = false;

export interface RecordingAudioRuntime {
  platform?: NodeJS.Platform;
  checkPipewire?: () => Promise<boolean>;
  spawnPipewire?: () => ChildProcessWithoutNullStreams;
  now?: () => number;
}

async function defaultCheckPipewire(): Promise<boolean> {
  try {
    await access(PIPEWIRE_BIN, fsConstants.X_OK);
    await pwRecordRawArgs();
    return true;
  } catch {
    return false;
  }
}

let rawFlag: string[] | undefined;
const readPwRecordHelp = () =>
  new Promise<string>((resolve, reject) => {
    execFile(PIPEWIRE_BIN, ['--help'], { encoding: 'utf8', timeout: 1000, maxBuffer: 64 * 1024 }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });
/** Newer PipeWire needs --raw to write bare PCM to stdout. PipeWire 1.0
 * (Ubuntu 24.04) has no such option and already writes bare PCM for '-'.
 * Probed once, asynchronously, before the first spawn (no sync I/O on IPC). */
export async function pwRecordRawArgs(help: () => Promise<string> = readPwRecordHelp): Promise<string[]> {
  if (rawFlag) return rawFlag;
  try {
    rawFlag = /(^|\s)--raw\b/m.test(await help()) ? ['--raw'] : [];
  } catch {
    // Keep the long-standing flag when the probe itself fails.
    rawFlag = ['--raw'];
  }
  return rawFlag;
}

/** Test seam. */
export function resetPwRecordRawArgsForTesting(): void {
  rawFlag = undefined;
}

function defaultSpawnPipewire(): ChildProcessWithoutNullStreams {
  return spawn(
    PIPEWIRE_BIN,
    [
      ...(rawFlag ?? ['--raw']),
      '--format', 'f32',
      '--rate', '48000',
      '--channels', '2',
      '--latency', '20ms',
      '--properties', '{ stream.capture.sink=true node.name=cindy-recording-audio media.role=Screen }',
      '-',
    ],
    { stdio: 'pipe' },
  );
}

function appendBounded(
  current: Uint8Array<ArrayBuffer>,
  incoming: Uint8Array,
  maxBytes = MAX_PCM_BYTES,
): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(current.length + incoming.length);
  joined.set(current);
  joined.set(incoming, current.length);
  if (joined.length <= maxBytes) return joined;
  const discard = Math.ceil((joined.length - maxBytes) / BYTES_PER_FRAME) * BYTES_PER_FRAME;
  return joined.subarray(discard);
}

/** Preserve ordinary levels linearly while smoothly limiting summed peaks within [-1, 1]. */
function softLimitSample(value: number): number {
  const abs = Math.abs(value);
  if (abs <= 0.89) return value;
  const limited = 0.89 + 0.11 * Math.tanh((abs - 0.89) / 0.11);
  return value < 0 ? -limited : limited;
}

interface TimedSegment {
  startFrame: number;
  endFrame: number;
  data: Uint8Array;
}

interface StreamTimeline {
  nextFrame: number | null;
  segments: TimedSegment[];
}

function trimStreamBefore(stream: StreamTimeline, cutoffFrame: number): void {
  let dropCount = 0;
  for (let i = 0; i < stream.segments.length; i += 1) {
    const seg = stream.segments[i];
    if (seg.endFrame <= cutoffFrame) {
      dropCount = i + 1;
      continue;
    }
    if (seg.startFrame < cutoffFrame) {
      const skipFrames = cutoffFrame - seg.startFrame;
      stream.segments[i] = {
        startFrame: cutoffFrame,
        endFrame: seg.endFrame,
        data: seg.data.subarray(skipFrames * BYTES_PER_FRAME),
      };
    }
    break;
  }
  if (dropCount > 0) stream.segments.splice(0, dropCount);
}

function trimStreamAfter(stream: StreamTimeline, cutoffFrame: number): void {
  while (stream.segments.length > 0) {
    const last = stream.segments[stream.segments.length - 1];
    if (last.startFrame >= cutoffFrame) {
      stream.segments.pop();
      continue;
    }
    if (last.endFrame > cutoffFrame) {
      const keepFrames = cutoffFrame - last.startFrame;
      stream.segments[stream.segments.length - 1] = {
        startFrame: last.startFrame,
        endFrame: cutoffFrame,
        data: last.data.subarray(0, keepFrames * BYTES_PER_FRAME),
      };
    }
    break;
  }
}

function accumulateStream(
  segments: readonly TimedSegment[],
  startFrame: number,
  endFrame: number,
  sum: Float32Array,
  presence: Uint8Array,
  bit: number,
): void {
  for (const seg of segments) {
    if (seg.endFrame <= startFrame) continue;
    if (seg.startFrame >= endFrame) break;
    const from = Math.max(seg.startFrame, startFrame);
    const to = Math.min(seg.endFrame, endFrame);
    const view = new DataView(seg.data.buffer, seg.data.byteOffset, seg.data.byteLength);
    let srcByte = (from - seg.startFrame) * BYTES_PER_FRAME;
    let dstFrame = from - startFrame;
    for (let frame = from; frame < to; frame += 1, dstFrame += 1, srcByte += BYTES_PER_FRAME) {
      const base = dstFrame * 2;
      sum[base] += view.getFloat32(srcByte, true);
      sum[base + 1] += view.getFloat32(srcByte + 4, true);
      presence[dstFrame] |= bit;
    }
  }
}

function renderMixedSpan(
  sysSegments: readonly TimedSegment[],
  micSegments: readonly TimedSegment[],
  startFrame: number,
  endFrame: number,
): Uint8Array {
  const frames = endFrame - startFrame;
  const sum = new Float32Array(frames * 2);
  const presence = new Uint8Array(frames);
  accumulateStream(sysSegments, startFrame, endFrame, sum, presence, 1);
  accumulateStream(micSegments, startFrame, endFrame, sum, presence, 2);

  const out = new Uint8Array(frames * BYTES_PER_FRAME);
  const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let frame = 0; frame < frames; frame += 1) {
    const base = frame * 2;
    const outByte = frame * BYTES_PER_FRAME;
    if (presence[frame] === 3) {
      outView.setFloat32(outByte, softLimitSample(sum[base]), true);
      outView.setFloat32(outByte + 4, softLimitSample(sum[base + 1]), true);
    } else if (presence[frame] !== 0) {
      outView.setFloat32(outByte, sum[base], true);
      outView.setFloat32(outByte + 4, sum[base + 1], true);
    }
  }
  return out;
}

/**
 * Aligns Linux PipeWire system audio and Electron microphone AudioWorklet PCM
 * onto a single shared monotonic 48 kHz capture timeline (matching the shared
 * AudioContext real-time clock on Windows and macOS):
 * - First chunk of `len` frames at `nowFrame` anchors to `[nowFrame - len, nowFrame)`.
 * - Subsequent chunks stay sample-contiguous at `nextFrame` within ±25 ms jitter;
 *   larger positive drift re-anchors forward to live time after a stall, and larger
 *   negative drift snaps back to live time (never before `emittedUntilFrame`).
 * - Any samples strictly before `emittedUntilFrame` are clipped/discarded on push
 *   so already-emitted solo spans are never mixed with late-arriving audio.
 * - `read()` emits up to `min(latestEnd, max(bothReadyEnd, holdbackEnd))` capped at
 *   100 ms (`38400` bytes).
 */
export class TimelineAudioMixer {
  private originMs: number | null = null;
  private lastNowMs: number | null = null;
  private emittedUntilFrame: number | null = null;
  private readonly streams: Record<'system' | 'microphone', StreamTimeline> = {
    system: { nextFrame: null, segments: [] },
    microphone: { nextFrame: null, segments: [] },
  };

  private toTimelineFrame(rawNowMs: number): number {
    if (this.lastNowMs === null || rawNowMs > this.lastNowMs) {
      this.lastNowMs = rawNowMs;
    }
    const nowMs = this.lastNowMs;
    if (this.originMs === null) {
      this.originMs = nowMs;
    }
    return Math.round((nowMs - this.originMs) * FRAMES_PER_MS);
  }

  push(source: 'system' | 'microphone', raw: Uint8Array, rawNowMs: number): void {
    const alignedBytes = raw.byteLength - (raw.byteLength % BYTES_PER_FRAME);
    if (alignedBytes <= 0) return;
    let pcm = alignedBytes === raw.byteLength ? raw : raw.subarray(0, alignedBytes);
    let len = pcm.byteLength / BYTES_PER_FRAME;
    if (len > MAX_PCM_FRAMES) {
      pcm = pcm.subarray((len - MAX_PCM_FRAMES) * BYTES_PER_FRAME);
      len = MAX_PCM_FRAMES;
    }

    const nowFrame = this.toTimelineFrame(rawNowMs);
    const arrivalStart = nowFrame - len;
    const stream = this.streams[source];

    let startFrame: number;
    if (stream.nextFrame === null) {
      startFrame = arrivalStart;
    } else {
      const drift = arrivalStart - stream.nextFrame;
      if (Math.abs(drift) <= MAX_MIX_DRIFT_FRAMES) {
        startFrame = stream.nextFrame;
      } else if (drift > MAX_MIX_DRIFT_FRAMES) {
        startFrame = arrivalStart;
      } else {
        startFrame = this.emittedUntilFrame !== null
          ? Math.max(this.emittedUntilFrame, arrivalStart)
          : arrivalStart;
        trimStreamAfter(stream, startFrame);
      }
    }

    const endFrame = startFrame + len;
    stream.nextFrame = endFrame;

    if (this.emittedUntilFrame !== null && startFrame < this.emittedUntilFrame) {
      if (endFrame <= this.emittedUntilFrame) return;
      const skipFrames = this.emittedUntilFrame - startFrame;
      pcm = pcm.subarray(skipFrames * BYTES_PER_FRAME);
      startFrame = this.emittedUntilFrame;
    }

    stream.segments.push({ startFrame, endFrame, data: pcm });
    trimStreamBefore(stream, endFrame - MAX_PCM_FRAMES);
  }

  read(rawNowMs: number): Uint8Array {
    const sys = this.streams.system;
    const mic = this.streams.microphone;
    if (!sys.segments.length && !mic.segments.length) return new Uint8Array(0);

    const nowFrame = this.toTimelineFrame(rawNowMs);
    const sysBufStart = sys.segments.length ? sys.segments[0].startFrame : null;
    const micBufStart = mic.segments.length ? mic.segments[0].startFrame : null;
    const sysBufEnd = sys.segments.length ? sys.segments[sys.segments.length - 1].endFrame : null;
    const micBufEnd = mic.segments.length ? mic.segments[mic.segments.length - 1].endFrame : null;

    const earliestStart = Math.min(
      sysBufStart ?? Number.POSITIVE_INFINITY,
      micBufStart ?? Number.POSITIVE_INFINITY,
    );
    const latestEnd = Math.max(
      sysBufEnd ?? Number.NEGATIVE_INFINITY,
      micBufEnd ?? Number.NEGATIVE_INFINITY,
    );

    const sysHorizon = sysBufEnd ?? sys.nextFrame;
    const micHorizon = micBufEnd ?? mic.nextFrame;
    const bothReadyEnd = sysHorizon !== null && micHorizon !== null
      ? Math.min(sysHorizon, micHorizon)
      : null;
    const holdbackEnd = Math.max(latestEnd, nowFrame) - MAX_MIX_LEAD_FRAMES;

    const targetEnd = bothReadyEnd !== null ? Math.max(bothReadyEnd, holdbackEnd) : holdbackEnd;
    const emitEnd = Math.min(latestEnd, targetEnd);
    let emitStart = this.emittedUntilFrame !== null
      ? Math.max(this.emittedUntilFrame, earliestStart)
      : earliestStart;

    if (emitEnd <= emitStart) return new Uint8Array(0);
    if (emitEnd - emitStart > MAX_PCM_FRAMES) {
      emitStart = emitEnd - MAX_PCM_FRAMES;
    }

    const out = renderMixedSpan(sys.segments, mic.segments, emitStart, emitEnd);
    trimStreamBefore(sys, emitEnd);
    trimStreamBefore(mic, emitEnd);
    this.emittedUntilFrame = emitEnd;
    return out;
  }

  reset(): void {
    this.originMs = null;
    this.lastNowMs = null;
    this.emittedUntilFrame = null;
    this.streams.system.nextFrame = null;
    this.streams.system.segments.length = 0;
    this.streams.microphone.nextFrame = null;
    this.streams.microphone.segments.length = 0;
  }
}

export function registerRecordingAudioIpc(): void {
  if (registered) return;
  registered = true;
  ipcMain.handle(RECORDING_AUDIO.REGISTER, (event) => {
    const host = hosts.get(event.sender.id);
    if (!host?.window) return throwIpcError('PERMISSION_DENIED', 'Invalid recording process');
    host.window.registered(event);
    return host.windowOptions;
  });
  ipcMain.on(RECORDING_AUDIO.DATA, (event, bytes: unknown) => {
    const host = hosts.get(event.sender.id);
    if (!host?.window || event.senderFrame !== event.sender.mainFrame) return;
    try { host.window.assertSender(event as IpcMainInvokeEvent); } catch { return; }
    host.accept(bytes);
  });
  ipcMain.on(RECORDING_AUDIO.STATE, (event, error: unknown) => {
    const host = hosts.get(event.sender.id);
    if (!host?.window || event.senderFrame !== event.sender.mainFrame) return;
    try { host.window.assertSender(event as IpcMainInvokeEvent); } catch { return; }
    if (error === undefined) host.ready();
    else host.fail(error === 'systemAudioFailed' || error === 'microphoneFailed' ? error : 'audioFailed');
  });
}

/** Owns only this local recording's audio. Destroying the capture process revokes
 * even uncooperative media streams; the reusable screenshot UI never gets one. */
export class RecordingAudioHost {
  readonly window: DesktopCaptureWindow | null;
  readonly windowOptions: RecordingAudioOptions;
  private readonly useLinuxSystemAudio: boolean;
  private readonly checkPipewire: () => Promise<boolean>;
  private readonly spawnPipewire: () => ChildProcessWithoutNullStreams;
  private readonly now: () => number;
  private readonly dualMixer: TimelineAudioMixer | null;
  private samples = new Uint8Array(0);
  private pipewireSamples = new Uint8Array(0);
  private pipewireRaw = Buffer.alloc(0);
  private pipewireChild: ChildProcessWithoutNullStreams | null = null;
  private failure: RecordingAudioError | null = null;
  private stopped = false;
  private lastData: number;
  private lastPipewireData: number;
  private resolveReady: (() => void) | null = null;
  private rejectReady: ((error: Error) => void) | null = null;
  private resolvePipewireReady: (() => void) | null = null;
  private rejectPipewireReady: ((error: Error) => void) | null = null;

  constructor(
    readonly options: RecordingAudioOptions,
    private readonly displayId: number,
    runtime: RecordingAudioRuntime = {},
  ) {
    const platform = runtime.platform ?? process.platform;
    this.useLinuxSystemAudio = platform === 'linux' && options.system;
    this.checkPipewire = runtime.checkPipewire ?? defaultCheckPipewire;
    this.spawnPipewire = runtime.spawnPipewire ?? defaultSpawnPipewire;
    this.now = runtime.now ?? (() => performance.now());
    this.lastData = this.now();
    this.lastPipewireData = this.lastData;
    this.windowOptions = this.useLinuxSystemAudio
      ? { system: false, microphone: options.microphone }
      : options;
    const needsWindow = !this.useLinuxSystemAudio || options.microphone;
    this.window = needsWindow
      ? new DesktopCaptureWindow(() => this.fail('audioFailed'), 'recording', this.windowOptions)
      : null;
    this.dualMixer = this.useLinuxSystemAudio && this.window ? new TimelineAudioMixer() : null;
  }

  private async startPipewire(): Promise<void> {
    if (!(await this.checkPipewire())) {
      this.failure = 'systemAudioFailed';
      throw new Error('systemAudioFailed');
    }
    if (this.stopped) throw new Error(this.failure ?? 'systemAudioFailed');
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnPipewire();
    } catch {
      this.failure = 'systemAudioFailed';
      throw new Error('systemAudioFailed');
    }
    this.pipewireChild = child;
    this.lastPipewireData = this.now();
    const ready = new Promise<void>((resolve, reject) => {
      this.resolvePipewireReady = resolve;
      this.rejectPipewireReady = reject;
    });
    const timer = setTimeout(() => this.fail('systemAudioFailed'), PIPEWIRE_READY_TIMEOUT_MS);
    child.stderr.resume();
    child.stdin.on('error', () => {});
    const onFailed = () => {
      if (this.pipewireChild !== child) return;
      this.fail('systemAudioFailed');
    };
    child.once('error', onFailed);
    child.once('exit', onFailed);
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.stopped || this.pipewireChild !== child || !chunk.length) return;
      const now = this.now();
      this.lastPipewireData = now;
      const joined = Buffer.concat([this.pipewireRaw, chunk]);
      const aligned = joined.length - (joined.length % BYTES_PER_FRAME);
      this.pipewireRaw = Buffer.from(joined.subarray(aligned));
      if (aligned > 0) {
        const frames = Uint8Array.from(joined.subarray(0, aligned));
        if (this.dualMixer) {
          this.dualMixer.push('system', frames, now);
        } else {
          this.pipewireSamples = appendBounded(this.pipewireSamples, frames);
        }
        this.resolvePipewireReady?.();
        this.resolvePipewireReady = this.rejectPipewireReady = null;
      }
    });
    try {
      await ready;
    } finally {
      clearTimeout(timer);
    }
  }

  async start(): Promise<void> {
    const tasks: Promise<void>[] = [];
    let windowTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.useLinuxSystemAudio) {
        const pipewireReady = this.startPipewire();
        void pipewireReady.catch(() => {});
        tasks.push(pipewireReady);
      }
      if (this.window) {
        const window = this.window;
        const ready = new Promise<void>((resolve, reject) => {
          this.resolveReady = resolve;
          this.rejectReady = reject;
        });
        // Permission prompts can remain open; cancellation still destroys the owner.
        windowTimer = setTimeout(() => this.fail('audioFailed'), 60_000);
        const starting = window.start();
        const completed = Promise.all([starting, ready]).then(() => {});
        // Window construction can fail before there is an owner to register.
        // Observe both promises even if the synchronous setup below then fails.
        void completed.catch(() => {});
        const owner = window.contents;
        if (!owner) throw new Error('audioFailed');
        hosts.set(owner.id, this);
        if (this.windowOptions.system) {
          owner.session.setDisplayMediaRequestHandler((request, callback) => {
            if (this.stopped || !this.windowOptions.system || request.frame !== owner.mainFrame || !request.videoRequested || !request.audioRequested) {
              callback({}); return;
            }
            void enumerateDesktopSources(() => desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }), 5000)
              .then(sources => {
                const source = sources.find(item => item.display_id === String(this.displayId));
                // Only the isolated capture process receives a video source. Its
                // video is immediately stopped; no uncropped pixels leave it.
                callback(!this.stopped && !owner.isDestroyed() && window.contents === owner && source
                  ? { video: source, audio: 'loopback' } : {});
              }, () => callback({}));
          });
        }
        tasks.push(completed);
      }
      await Promise.all(tasks);
    } catch (error) {
      this.stop();
      throw error;
    } finally {
      if (windowTimer) clearTimeout(windowTimer);
    }
  }

  ready(): void { this.lastData = this.now(); this.resolveReady?.(); this.resolveReady = this.rejectReady = null; }
  fail(error: RecordingAudioError): void { this.failure = error; this.stop(); }
  accept(raw: unknown): void {
    if (this.stopped) return;
    if (!(raw instanceof Uint8Array) || !raw.length || raw.length > MAX_PCM_BYTES || raw.length % BYTES_PER_FRAME) { this.fail('audioFailed'); return; }
    const now = this.now();
    this.lastData = now;
    if (this.dualMixer) {
      this.dualMixer.push('microphone', raw, now);
    } else {
      this.samples = appendBounded(this.samples, raw);
    }
  }
  read(): Uint8Array {
    const now = this.now();
    if (!this.stopped && this.window && now - this.lastData > 3000) this.fail('audioFailed');
    if (!this.stopped && this.useLinuxSystemAudio && now - this.lastPipewireData > 3000) this.fail('systemAudioFailed');
    if (this.stopped) return throwIpcError('INTERNAL', this.failure ?? 'audioFailed');
    if (!this.useLinuxSystemAudio) {
      const result = this.samples;
      this.samples = new Uint8Array(0);
      return result;
    }
    if (!this.dualMixer) {
      const result = this.pipewireSamples;
      this.pipewireSamples = new Uint8Array(0);
      return result;
    }
    return this.dualMixer.read(now);
  }
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    const error = new Error(this.failure ?? 'audioFailed');
    this.rejectReady?.(error);
    this.resolveReady = this.rejectReady = null;
    this.rejectPipewireReady?.(new Error(this.failure ?? 'systemAudioFailed'));
    this.resolvePipewireReady = this.rejectPipewireReady = null;
    const owner = this.window?.contents;
    if (owner) hosts.delete(owner.id);
    this.window?.dispose();
    const child = this.pipewireChild;
    this.pipewireChild = null;
    if (child) {
      child.stdin.destroy();
      child.kill('SIGKILL');
    }
    this.samples = new Uint8Array(0);
    this.pipewireSamples = new Uint8Array(0);
    this.pipewireRaw = Buffer.alloc(0);
    this.dualMixer?.reset();
  }
}
