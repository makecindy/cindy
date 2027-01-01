import { createRequire } from 'node:module';
import * as os from 'node:os';
import type sharp from 'sharp';

export type SharpModule = typeof sharp;

export const SHARP_MAX_CONCURRENCY = 4;
export const SHARP_CACHE_OPTIONS = {
  memory: 20,
  files: 10,
  items: 50,
} as const;

let cachedSharp: SharpModule | null = null;
let testSharpOverride: SharpModule | null = null;
let sharpLoader: () => SharpModule = requireSharp;

export function resolveSharpConcurrency(
  parallelism = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : os.cpus().length,
): number {
  const safe = Number.isFinite(parallelism) ? Math.floor(parallelism) : 1;
  return Math.min(SHARP_MAX_CONCURRENCY, Math.max(1, Math.floor(safe / 2)));
}

export function configureSharp(mod: SharpModule, parallelism?: number): void {
  if (typeof mod.concurrency === 'function') {
    mod.concurrency(resolveSharpConcurrency(parallelism));
  }
  if (typeof mod.cache === 'function') {
    mod.cache({ ...SHARP_CACHE_OPTIONS });
  }
}

function requireSharp(): SharpModule {
  const req: NodeJS.Require =
    typeof require === 'function' ? require : createRequire(import.meta.url);
  return req('sharp') as SharpModule;
}

export function getSharp(): SharpModule {
  if (testSharpOverride) return testSharpOverride;
  if (!cachedSharp) {
    const loaded = sharpLoader();
    configureSharp(loaded);
    cachedSharp = loaded;
  }
  return cachedSharp;
}

export function setSharpForTest(loader: SharpModule | null): void {
  testSharpOverride = loader;
}

export function setSharpLoaderForTest(loader: (() => SharpModule) | null): void {
  sharpLoader = loader ?? requireSharp;
  cachedSharp = null;
}
