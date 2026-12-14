import type { SharedWiringServices } from './services.js';

export type Wave4CloudWindowsServices = Pick<SharedWiringServices, never>;

export function wireWave4CloudWindows(_ports: Wave4CloudWindowsServices) {
  return {};
}
