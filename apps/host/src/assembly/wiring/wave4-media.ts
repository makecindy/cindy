import type { SharedWiringServices } from './services.js';

export type Wave4MediaServices = Pick<SharedWiringServices, never>;

export function wireWave4Media(_ports: Wave4MediaServices) {
  return {};
}
