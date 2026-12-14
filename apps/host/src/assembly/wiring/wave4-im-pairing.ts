import type { SharedWiringServices } from './services.js';

export type Wave4ImPairingServices = Pick<SharedWiringServices, never>;

export function wireWave4ImPairing(_ports: Wave4ImPairingServices) {
  return {};
}
