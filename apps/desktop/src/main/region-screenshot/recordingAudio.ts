import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { desktopCapturer, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { DesktopCaptureWindow } from '../remote-desktop/captureWindow';
import { enumerateDesktopSources } from '../remote-desktop/captureSource';
import { throwIpcError } from '../utils/ipcValidate';
import { RECORDING_AUDIO, type RecordingAudioOptions, type RecordingAudioError } from '../../shared/recordingAudio';

const hosts = new Map<number, RecordingAudioHost>();
const BYTES_PER_FRAME = 8; // Stereo float32 at 48 kHz.
const MAX_PCM_BYTES = 38400; // 100 ms, stereo float32 at 48 kHz; never retain history.
const MAX_MIX_LEAD_BYTES = 9600; // 25 ms tolerance before flushing an unmatched stream.
const PIPEWIRE_BIN = '/usr/bin/pw-record';
const PIPEWIRE_READY_TIMEOUT_MS = 5000;
let registered = false;

export interface RecordingAudioRuntime {
  platform?: NodeJS.Platform;
  checkPipewire?: () => Promise<boolean>;
  spawnPipewire?: () => ChildProcessWithoutNullStreams;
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

function mixAlignedStereoF32(a: Uint8Array, b: Uint8Array, bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  const viewA = new DataView(a.buffer, a.byteOffset, bytes);
  const viewB = new DataView(b.buffer, b.byteOffset, bytes);
  const viewOut = new DataView(out.buffer, out.byteOffset, bytes);
  for (let offset = 0; offset < bytes; offset += 4) {
    viewOut.setFloat32(offset, softLimitSample(viewA.getFloat32(offset, true) + viewB.getFloat32(offset, true)), true);
  }
  return out;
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
  private samples = new Uint8Array(0);
  private pipewireSamples = new Uint8Array(0);
  private pipewireRaw = Buffer.alloc(0);
  private pipewireChild: ChildProcessWithoutNullStreams | null = null;
  private failure: RecordingAudioError | null = null;
  private stopped = false;
  private lastData = Date.now();
  private lastPipewireData = Date.now();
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
    this.windowOptions = this.useLinuxSystemAudio
      ? { system: false, microphone: options.microphone }
      : options;
    const needsWindow = !this.useLinuxSystemAudio || options.microphone;
    this.window = needsWindow
      ? new DesktopCaptureWindow(() => this.fail('audioFailed'), 'recording', this.windowOptions)
      : null;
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
    this.lastPipewireData = Date.now();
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
      this.lastPipewireData = Date.now();
      const joined = Buffer.concat([this.pipewireRaw, chunk]);
      const aligned = joined.length - (joined.length % BYTES_PER_FRAME);
      this.pipewireRaw = Buffer.from(joined.subarray(aligned));
      if (aligned > 0) {
        this.pipewireSamples = appendBounded(this.pipewireSamples, Uint8Array.from(joined.subarray(0, aligned)));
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

  ready(): void { this.lastData = Date.now(); this.resolveReady?.(); this.resolveReady = this.rejectReady = null; }
  fail(error: RecordingAudioError): void { this.failure = error; this.stop(); }
  accept(raw: unknown): void {
    if (this.stopped) return;
    if (!(raw instanceof Uint8Array) || !raw.length || raw.length > MAX_PCM_BYTES || raw.length % BYTES_PER_FRAME) { this.fail('audioFailed'); return; }
    this.lastData = Date.now();
    this.samples = appendBounded(this.samples, raw);
  }
  read(): Uint8Array {
    const now = Date.now();
    if (!this.stopped && this.window && now - this.lastData > 3000) this.fail('audioFailed');
    if (!this.stopped && this.useLinuxSystemAudio && now - this.lastPipewireData > 3000) this.fail('systemAudioFailed');
    if (this.stopped) return throwIpcError('INTERNAL', this.failure ?? 'audioFailed');
    if (!this.useLinuxSystemAudio) {
      const result = this.samples;
      this.samples = new Uint8Array(0);
      return result;
    }
    if (!this.window) {
      const result = this.pipewireSamples;
      this.pipewireSamples = new Uint8Array(0);
      return result;
    }
    const overlap = Math.min(this.samples.length, this.pipewireSamples.length);
    if (overlap > 0) {
      const mixed = mixAlignedStereoF32(this.samples, this.pipewireSamples, overlap);
      this.samples = this.samples.subarray(overlap);
      this.pipewireSamples = this.pipewireSamples.subarray(overlap);
      return mixed;
    }
    if (this.samples.length > MAX_MIX_LEAD_BYTES) {
      const flush = this.samples.length - MAX_MIX_LEAD_BYTES;
      const out = this.samples.subarray(0, flush);
      this.samples = this.samples.subarray(flush);
      return out;
    }
    if (this.pipewireSamples.length > MAX_MIX_LEAD_BYTES) {
      const flush = this.pipewireSamples.length - MAX_MIX_LEAD_BYTES;
      const out = this.pipewireSamples.subarray(0, flush);
      this.pipewireSamples = this.pipewireSamples.subarray(flush);
      return out;
    }
    return new Uint8Array(0);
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
  }
}
