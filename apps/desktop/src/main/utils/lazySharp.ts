import { createRequire } from 'node:module';
import type sharp from 'sharp';

export type SharpModule = typeof sharp;

let cachedSharp: SharpModule | null = null;
let testSharpOverride: SharpModule | null = null;

function requireSharp(): SharpModule {
  const req: NodeJS.Require =
    typeof require === 'function' ? require : createRequire(import.meta.url);
  return req('sharp') as SharpModule;
}

/**
 * Lazy loader for `sharp` so Electron main does not load `libvips-cpp` (~17.7 MB)
 * during cold startup before any image operation runs.
 */
export function getSharp(): SharpModule {
  if (testSharpOverride) return testSharpOverride;
  if (!cachedSharp) {
    cachedSharp = requireSharp();
  }
  return cachedSharp;
}

/** Test-only hook to replace or clear the lazy sharp loader. */
export function setSharpForTest(loader: SharpModule | null): void {
  testSharpOverride = loader;
}
