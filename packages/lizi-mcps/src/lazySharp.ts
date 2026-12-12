import { createRequire } from 'node:module';
import type sharp from 'sharp';

type SharpFactory = typeof sharp;
let cachedSharp: SharpFactory | null = null;

export function getSharp(): SharpFactory {
  if (!cachedSharp) {
    const req: NodeJS.Require = typeof require === 'function' ? require : createRequire(import.meta.url);
    cachedSharp = req('sharp') as SharpFactory;
  }
  return cachedSharp;
}
