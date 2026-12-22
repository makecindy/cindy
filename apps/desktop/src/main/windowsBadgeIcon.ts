import { randomUUID } from 'node:crypto';
import { nativeImage, type NativeImage } from 'electron';

import {
  isWindowsBadgeScaleFactor,
  parseWindowsBadgeRenderResponse,
  windowsBadgeLabel,
  WINDOWS_BADGE_MAX_SCALES_PER_REQUEST,
  type WindowsBadgeRenderRequest,
} from './windowsBadgeRenderProtocol';

export const WINDOWS_BADGE_SCALE_FACTORS = [1, 1.25, 1.5, 2, 3] as const;
export const WINDOWS_BADGE_RENDER_TIMEOUT_MS = 10_000;
export const WINDOWS_BADGE_CACHE_ENTRIES = 48;

export type WindowsBadgeImages = ReadonlyMap<number, Buffer>;

export interface WindowsBadgeRenderChildLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): void;
  on(event: 'exit', listener: (code: number) => void): void;
  on(event: 'error', listener: (type: string, location: string, report: string) => void): void;
  kill(): boolean;
}

export interface WindowsBadgeRenderer {
  cached(count: number, scaleFactors: readonly number[]): WindowsBadgeImages | null;
  render(count: number, scaleFactors: readonly number[]): Promise<WindowsBadgeImages>;
}

interface WindowsBadgeRendererOptions {
  fork: () => WindowsBadgeRenderChildLike;
  timeoutMs?: number;
  cacheEntries?: number;
}

export function createWindowsBadgeRenderer(
  options: WindowsBadgeRendererOptions,
): WindowsBadgeRenderer {
  const timeoutMs = options.timeoutMs ?? WINDOWS_BADGE_RENDER_TIMEOUT_MS;
  const cacheEntries = Math.max(
    WINDOWS_BADGE_MAX_SCALES_PER_REQUEST,
    options.cacheEntries ?? WINDOWS_BADGE_CACHE_ENTRIES,
  );
  const cache = new Map<string, Buffer>();
  const cacheKey = (label: string, scaleFactor: number): string => `${label}@${scaleFactor}`;

  const remember = (label: string, images: ReadonlyMap<number, Buffer>): void => {
    for (const [scaleFactor, png] of images) {
      const key = cacheKey(label, scaleFactor);
      cache.delete(key);
      cache.set(key, png);
    }
    while (cache.size > cacheEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const collect = (label: string, scaleFactors: readonly number[]) => {
    const images = new Map<number, Buffer>();
    const missing: number[] = [];
    for (const scaleFactor of scaleFactors) {
      const png = cache.get(cacheKey(label, scaleFactor));
      if (png) images.set(scaleFactor, png);
      else missing.push(scaleFactor);
    }
    return { images, missing };
  };

  return {
    cached(count, scaleFactors) {
      const label = windowsBadgeLabel(count);
      const { images, missing } = collect(label, normalizeScaleFactors(scaleFactors));
      if (missing.length > 0) return null;
      remember(label, images);
      return images;
    },
    async render(count, scaleFactors) {
      if (!Number.isSafeInteger(count) || count <= 0) {
        throw new Error('Windows badge count must be a positive integer');
      }
      const label = windowsBadgeLabel(count);
      const { images, missing } = collect(label, normalizeScaleFactors(scaleFactors));
      if (missing.length > 0) {
        const pngs = await runRenderJob(options.fork, label, missing, timeoutMs);
        missing.forEach((scaleFactor, index) => images.set(scaleFactor, pngs[index]));
      }
      remember(label, images);
      return images;
    },
  };
}

function normalizeScaleFactors(scaleFactors: readonly number[]): number[] {
  const unique = [...new Set(scaleFactors)];
  if (
    unique.length === 0 ||
    unique.length > WINDOWS_BADGE_MAX_SCALES_PER_REQUEST ||
    !unique.every(isWindowsBadgeScaleFactor)
  ) {
    throw new Error('Windows badge scale factors are out of range');
  }
  return unique;
}

function runRenderJob(
  fork: () => WindowsBadgeRenderChildLike,
  label: string,
  scaleFactors: number[],
  timeoutMs: number,
): Promise<Buffer[]> {
  const id = randomUUID();
  return new Promise<Buffer[]>((resolve, reject) => {
    let child: WindowsBadgeRenderChildLike;
    try {
      child = fork();
    } catch (error) {
      reject(new Error('Windows badge renderer failed to start', { cause: error }));
      return;
    }
    let settled = false;
    const finish = (complete: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killChild(child);
      complete();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error('Windows badge renderer timed out')));
    }, timeoutMs);
    timer.unref?.();

    child.on('message', (message) => {
      const response = parseWindowsBadgeRenderResponse(message, id, scaleFactors.length);
      if (!response) return;
      if (!response.ok) {
        finish(() => reject(new Error(`Windows badge renderer failed: ${response.error}`)));
        return;
      }
      finish(() => resolve(response.pngs.map((png) => Buffer.from(png))));
    });
    child.on('error', (type, location) => {
      finish(() =>
        reject(
          new Error(`Windows badge renderer crashed: ${type}${location ? ` (${location})` : ''}`),
        ),
      );
    });
    child.on('exit', (code) => {
      finish(() => reject(new Error(`Windows badge renderer exited with code ${String(code)}`)));
    });

    const request: WindowsBadgeRenderRequest = { kind: 'render', id, label, scaleFactors };
    try {
      child.postMessage(request);
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

function killChild(child: WindowsBadgeRenderChildLike): boolean {
  try {
    return child.kill();
  } catch {
    return false;
  }
}

export function createWindowsBadgeIcon(images: WindowsBadgeImages): NativeImage {
  const icon = nativeImage.createEmpty();
  for (const scaleFactor of WINDOWS_BADGE_SCALE_FACTORS) {
    const png = images.get(scaleFactor);
    if (!png) continue;
    icon.addRepresentation({
      scaleFactor,
      dataURL: `data:image/png;base64,${png.toString('base64')}`,
    });
  }
  return icon;
}
