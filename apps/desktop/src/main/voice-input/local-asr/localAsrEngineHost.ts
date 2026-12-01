import path from 'node:path';
// eslint-disable-next-line no-restricted-imports -- local offline ASR inference is CPU-isolated and never touches the database.
import { Worker } from 'node:worker_threads';

import {
  localAsrModelSpecKey,
  type LocalAsrModelSpec,
  type LocalAsrWorkerRequest,
  type LocalAsrWorkerResponse,
} from './localAsrWorkerProtocol.js';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type RequestBody = DistributiveOmit<LocalAsrWorkerRequest, 'id'>;
type OkResponse = Extract<LocalAsrWorkerResponse, { ok: true }>;

type Pending = {
  resolve: (response: OkResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export interface LocalAsrDecodeEngine {
  warm(language?: string): Promise<void>;
  transcribe(samples: Float32Array, sampleRate: number, language?: string): Promise<string>;
}

/** Stop the idle inference worker after 10 minutes to free model RAM. */
const IDLE_SHUTDOWN_MS = 10 * 60_000;
/** Loading the 240 MB model from a slow disk can take a while on first use. */
const INIT_TIMEOUT_MS = 60_000;
/**
 * Final decodes cover the whole recording. Allow half the audio length on top
 * of the base timeout: far above the model's real-time factor even on slow
 * CPUs, while a hung worker is still restarted.
 */
const TRANSCRIBE_TIMEOUT_PER_AUDIO_SECOND_MS = 500;

/**
 * Owns the dedicated sherpa-onnx offline ASR worker thread.
 * Mirrors SpeakerEngineHost: lazy start, idle memory reclamation, clean crash
 * recovery, and automatic reload when the model files or language change.
 */
export class LocalAsrEngineHost implements LocalAsrDecodeEngine {
  private worker: Worker | null = null;
  private loadedKey: string | null = null;
  private readyPromise: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly resolveModel: () => LocalAsrModelSpec | null,
    private readonly workerPath = path.join(__dirname, 'localAsrWorker.js'),
    private readonly requestTimeoutMs = 30_000,
  ) {}

  warm(language?: string): Promise<void> {
    return this.ensureReady(language);
  }

  async transcribe(samples: Float32Array, sampleRate: number, language?: string): Promise<string> {
    const ready = this.ensureReady(language);
    await ready;
    if (this.readyPromise !== ready) throw new Error('local ASR engine changed before transcription');
    const copy = samples.slice();
    const audioSeconds = sampleRate > 0 ? copy.length / sampleRate : 0;
    const response = await this.send(
      { op: 'transcribe', samples: copy, sampleRate },
      this.requestTimeoutMs + Math.ceil(audioSeconds * TRANSCRIBE_TIMEOUT_PER_AUDIO_SECOND_MS),
    );
    return response.text ?? '';
  }

  shutdown(reason = 'shutdown'): void {
    this.clearIdleTimer();
    const worker = this.worker;
    this.worker = null;
    this.loadedKey = null;
    this.readyPromise = null;
    this.rejectAll(new Error(`local ASR engine ${reason}`));
    // The worker drains synchronous native calls before processing dispose.
    // Terminating inside sherpa's N-API constructor can abort Electron itself.
    worker?.postMessage({ id: this.nextId++, op: 'dispose' } satisfies LocalAsrWorkerRequest);
  }

  private ensureReady(language?: string): Promise<void> {
    const spec = this.resolveModel();
    if (!spec) {
      return Promise.reject(new Error('The offline voice model is not downloaded yet.'));
    }
    const normalizedLang = (language ?? '').trim().toLowerCase();
    const key = localAsrModelSpecKey(spec, normalizedLang === 'auto' ? '' : normalizedLang.split(/[-_]/)[0] ?? '');
    if (this.readyPromise && this.loadedKey === key) {
      return this.readyPromise;
    }
    // Init messages run in order on the same worker, including language changes
    // requested while the initial background warm is still loading the model.
    this.loadedKey = key;
    const previous = this.readyPromise;
    const worker = this.worker;
    const initialize = () => {
      if (previous && this.worker !== worker) throw new Error('local ASR engine stopped before initialization');
      return this.send({ op: 'init', spec, language }, Math.max(this.requestTimeoutMs, INIT_TIMEOUT_MS)).then(() => undefined);
    };
    // A slow background warm must not consume the next model's load timeout.
    const ready = previous ? previous.then(initialize, initialize) : initialize();
    this.readyPromise = ready;
    ready.catch(() => {
      if (this.readyPromise === ready) this.shutdown('init_failed');
    });
    return ready;
  }

  private send(body: RequestBody, timeoutMs = this.requestTimeoutMs): Promise<OkResponse> {
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    const id = this.nextId++;
    this.clearIdleTimer();
    return new Promise<OkResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.worker === worker) this.shutdown('request_timeout');
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      const request = { ...body, id } as LocalAsrWorkerRequest;
      const transfer = 'samples' in request ? [request.samples.buffer as ArrayBuffer] : [];
      try {
        worker.postMessage(request, transfer);
      } catch {
        this.shutdown('send_failed');
      }
    });
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(this.workerPath);
    worker.on('message', (response: LocalAsrWorkerResponse) => {
      if (this.worker !== worker) return;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(response.id);
      if (response.ok) pending.resolve(response);
      else pending.reject(new Error(response.error));
      if (this.pending.size === 0) this.scheduleIdleShutdown();
    });
    const onGone = (error: Error): void => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.loadedKey = null;
      this.readyPromise = null;
      this.clearIdleTimer();
      this.rejectAll(error);
    };
    worker.on('error', onGone);
    worker.on('exit', (code) => onGone(new Error(`local ASR worker exited (${code})`)));
    worker.unref();
    this.worker = worker;
    return worker;
  }

  private rejectAll(error: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => this.shutdown('idle'), IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
