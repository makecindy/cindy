import os from 'node:os';
import {
  LARGE_IMAGE_MAX_PIXELS, type PreviewKind,
} from '../../shared/composerImagePreview.js';
import { createImagePreviewCache, THUMB_INPUT_MAX_BYTES } from '../device-link/chatThumbnail.js';
import { startMediaPreview } from './mediaPreviewProcess.desktop.js';
import { fullDecodeBytes, RENDER_OVERHEAD, SYSTEM_RESERVE } from './largeImageMemory.js';
import type { LargeImageRequest, LargeImageResult } from './largeImageProcess.js';

const MIB = 1024 * 1024;
const TIMEOUT_MS = 20_000;
const COOLDOWN_MS = 30_000;

type RenderResult = LargeImageResult | 'insufficient-memory' | null;
export type LargeImageRenderer = (request: LargeImageRequest, signal: AbortSignal) => Promise<RenderResult>;

export const renderInUtility: LargeImageRenderer = (request, signal) => new Promise(resolve => {
  const child = startMediaPreview('largeImageProcess.js');
  let done = false;
  const abort = () => finish(null);
  const timer = setTimeout(abort, TIMEOUT_MS);
  function finish(result: RenderResult) {
    if (done) return;
    done = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    child.kill();
    resolve(result);
  }
  signal.addEventListener('abort', abort, { once: true });
  child.once('message', finish);
  child.once('exit', abort);
  child.once('error', abort);
  try {
    child.postMessage(request);
  } catch {
    abort();
  }
});

interface PendingPreview {
  listeners: Set<() => boolean>;
  work: Promise<void>;
  controller: AbortController;
}

export function createLargeImagePreviews(render = renderInUtility, available = os.freemem) {
  const previews = createImagePreviewCache({ maxEntries: 48 });
  const details = createImagePreviewCache({ maxEntries: 8, maxBytes: 128 * MIB });
  const failures = new Map<string, number>();
  const pending = new Map<string, PendingPreview>();
  let pendingBytes = 0;
  let tail = Promise.resolve();

  function get(key: string, kind: PreviewKind) {
    return typeof kind === 'string' ? previews.get(key + ':' + kind) : details.get(key);
  }

  function request(key: string, kind: PreviewKind, bytes: Buffer, pixels: number, stale: () => boolean, signal: AbortSignal) {
    const cached = get(key, kind);
    if (cached) return cached;
    const detail = typeof kind === 'string' ? undefined : kind;
    const fullLimit = fullDecodeBytes(pixels, detail);
    if (bytes.length > THUMB_INPUT_MAX_BYTES || pixels > LARGE_IMAGE_MAX_PIXELS ||
        (failures.get(key) ?? 0) > Date.now()) return null;
    let job = pending.get(key);
    if (!job) {
      if (pending.size >= 12 || pendingBytes + bytes.length > 128 * MIB) return null;
      pendingBytes += bytes.length;
      const listeners = new Set<() => boolean>();
      const controller = new AbortController();
      const needed = () => !controller.signal.aborted && Array.from(listeners).some(isStale => !isStale());
      const work = tail.then(async () => {
        if (!needed()) return;
        try {
          const memoryLimit = Math.min(fullLimit, available() - SYSTEM_RESERVE);
          const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
          if (memoryLimit < (jpeg ? RENDER_OVERHEAD : fullLimit)) return;
          const result = await render({ bytes, detail, memoryLimit }, controller.signal);
          if (!needed() || result === 'insufficient-memory') return;
          if (result?.fit && (detail || (result.hover && result.thumb))) {
            if (detail) details.set(key, Buffer.from(result.fit));
            else {
              previews.set(key + ':thumb', Buffer.from(result.thumb!));
              previews.set(key + ':1', Buffer.from(result.hover!));
              previews.set(key + ':fit', Buffer.from(result.fit));
            }
            failures.delete(key);
            return;
          }
        } catch {
          if (!needed()) return;
        }
        if (failures.size >= 64) failures.delete(failures.keys().next().value!);
        failures.set(key, Date.now() + COOLDOWN_MS);
      }).finally(() => {
        pendingBytes -= bytes.length;
        if (pending.get(key)?.controller === controller) pending.delete(key);
      });
      tail = work;
      job = { listeners, work, controller };
      pending.set(key, job);
    }
    const current = job;
    current.listeners.add(stale);
    const leave = () => {
      current.listeners.delete(stale);
      if (current.listeners.size === 0 && pending.get(key) === current) {
        pending.delete(key);
        current.controller.abort();
      }
    };
    signal.addEventListener('abort', leave, { once: true });
    return current.work.then(() => get(key, kind)).finally(() => {
      signal.removeEventListener('abort', leave);
      leave();
    });
  }
  return { get, request };
}
