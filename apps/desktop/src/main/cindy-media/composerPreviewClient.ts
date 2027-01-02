import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ChatThumbnailRenderOptions, ChatThumbnailRenderer } from '../device-link/chatThumbnail';

export interface PreviewTask {
  id: number;
  bytes: Uint8Array;
  options?: ChatThumbnailRenderOptions;
}

const IDLE_MS = 60_000;
const RENDER_MS = 15_000;

export function createComposerPreviewRenderer(
  entry = path.join(__dirname, 'composerPreviewWorker.js'),
): ChatThumbnailRenderer<Buffer> {
  let worker: Worker | undefined;
  let idle: NodeJS.Timeout | undefined;
  let sequence = 0;
  const pending = new Map<number, (preview: Uint8Array | null) => void>();

  function stop(current: Worker) {
    if (worker !== current) return;
    worker = undefined;
    clearTimeout(idle);
    for (const finish of pending.values()) finish(null);
    void current.terminate();
  }

  function start() {
    const current = new Worker(entry);
    current.on('message', ({ id, preview }: { id: number; preview: Uint8Array | null }) => {
      if (worker === current) pending.get(id)?.(preview);
    });
    current.once('error', () => stop(current));
    current.once('exit', () => stop(current));
    return current;
  }

  return async (bytes, options) => {
    clearTimeout(idle);
    const current = worker ??= start();
    const id = ++sequence;
    current.ref();
    return new Promise<Buffer | null>((resolve) => {
      const timeout = setTimeout(() => stop(current), RENDER_MS);
      const finish = (preview: Uint8Array | null) => {
        clearTimeout(timeout);
        pending.delete(id);
        if (!pending.size && worker === current) {
          current.unref();
          idle = setTimeout(() => stop(current), IDLE_MS);
          idle.unref();
        }
        resolve(preview ? Buffer.from(preview.buffer, preview.byteOffset, preview.byteLength) : null);
      };
      pending.set(id, finish);
      try {
        const transfer = bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength;
        current.postMessage({ id, bytes, options } satisfies PreviewTask, transfer ? [bytes.buffer] : []);
      } catch {
        finish(null);
      }
    });
  };
}
