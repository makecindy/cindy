import fs from 'node:fs';
import path from 'node:path';
// eslint-disable-next-line no-restricted-imports -- isolate synchronous native keyword spotting from Electron main.
import { utilityProcess, type UtilityProcess } from 'electron';

import type { WakeWordModelSpec, WakeWordWorkerRequest, WakeWordWorkerResponse } from './protocol.js';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type WorkerBody = DistributiveOmit<WakeWordWorkerRequest, 'id'>;

type Pending = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const INIT_TIMEOUT_MS = 30_000;

export class WakeWordEngine {
  private worker: UtilityProcess | null = null;
  private initializing: Promise<void> | null = null;
  private signature = '';
  private nextId = 1;
  private captureEpoch = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(
    private readonly onDetected: (keyword: string) => void,
    private readonly onError: (message: string) => void,
    private readonly workerPath = path.join(__dirname, 'wakeWordWorker.js'),
  ) {}

  start(spec: WakeWordModelSpec, keywordsPath: string, threshold: number): Promise<void> {
    const keywordsText = fs.readFileSync(keywordsPath, 'utf8');
    const signature = `${spec.encoder}|${keywordsPath}|${keywordsText}|${threshold}`;
    if (this.signature === signature && this.initializing) return this.initializing;
    if (this.worker && this.signature === signature) return Promise.resolve();
    this.stop('restart');
    const worker = this.fork();
    this.signature = signature;
    const initializing = (async () => {
      try {
        await this.send({ op: 'init', spec, keywordsPath, threshold }, INIT_TIMEOUT_MS);
      } catch (error) {
        if (this.worker === worker) this.stop('init_failed');
        throw error;
      }
      if (this.worker !== worker) throw new Error('wake word engine stopped before initialization');
    })();
    this.initializing = initializing;
    void initializing.catch(() => {}).finally(() => {
      if (this.initializing === initializing) this.initializing = null;
    });
    return initializing;
  }

  signatureOf(spec: WakeWordModelSpec, keywordsPath: string, threshold: number): string | null {
    if (!this.worker && !this.initializing) return null;
    const keywordsText = fs.readFileSync(keywordsPath, 'utf8');
    const signature = `${spec.encoder}|${keywordsPath}|${keywordsText}|${threshold}`;
    return this.signature === signature ? signature : null;
  }

  feed(pcm: ArrayBuffer): void {
    if (!this.worker) return;
    try {
      this.worker.postMessage({
        id: this.nextId++,
        op: 'audio',
        pcm,
        epoch: this.captureEpoch,
      } satisfies WakeWordWorkerRequest);
    } catch {
      this.fail('send_failed');
    }
  }

  reset(): void {
    this.captureEpoch += 1;
    if (!this.worker) return;
    try {
      this.worker.postMessage({ id: this.nextId++, op: 'reset' } satisfies WakeWordWorkerRequest);
    } catch {
      this.fail('send_failed');
    }
  }

  stop(reason = 'stop'): void {
    const worker = this.worker;
    this.worker = null;
    this.initializing = null;
    this.signature = '';
    this.rejectAll(new Error(`wake word engine ${reason}`));
    if (!worker) return;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    const terminate = () => {
      const pid = worker.pid;
      if (pid === undefined) return;
      forceKill = setTimeout(() => {
        if (worker.pid === pid) {
          try { process.kill(pid, 'SIGKILL'); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') worker.kill();
          }
        }
      }, 1000);
      forceKill.unref?.();
      worker.kill();
    };
    if (worker.pid === undefined) worker.once('spawn', terminate);
    else terminate();
  }

  private fork(): UtilityProcess {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const worker = utilityProcess.fork(this.workerPath, [], {
      serviceName: 'cindy-wake-word',
      env,
      stdio: 'ignore',
    });
    worker.on('message', (response: WakeWordWorkerResponse) => {
      if ('event' in response) {
        if (
          response.event === 'detected' &&
          this.worker === worker &&
          response.epoch === this.captureEpoch
        ) {
          this.onDetected(response.keyword);
        }
        return;
      }
      const pending = this.pending.get(response.id);
      if (!pending) {
        if (!response.ok && this.worker === worker) this.onError(response.error);
        return;
      }
      clearTimeout(pending.timer);
      this.pending.delete(response.id);
      if (response.ok) pending.resolve();
      else pending.reject(new Error(response.error));
    });
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.signature = '';
      this.rejectAll(new Error(`wake word worker exited (${code})`));
      this.onError(`worker_exit_${code}`);
    });
    worker.on('error', () => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.signature = '';
      this.rejectAll(new Error('wake word worker error'));
      this.onError('worker_error');
    });
    this.worker = worker;
    return worker;
  }

  private send(body: WorkerBody, timeoutMs: number): Promise<void> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new Error('wake word engine is not running'));
    const id = this.nextId++;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.worker === worker) this.stop('request_timeout');
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        worker.postMessage({ ...body, id } as WakeWordWorkerRequest);
      } catch {
        this.stop('send_failed');
      }
    });
  }

  private rejectAll(error: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private fail(reason: string): void {
    this.stop(reason);
    this.onError(reason);
  }
}
