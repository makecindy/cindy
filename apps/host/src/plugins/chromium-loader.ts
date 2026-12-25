import { createRequire } from 'node:module';
import type { chromium } from 'playwright-core';

const requireHost = createRequire(import.meta.url);
let loaded: typeof chromium | undefined;

export function hostChromium(): typeof chromium {
  return loaded ??= (requireHost('playwright-core') as typeof import('playwright-core')).chromium;
}
