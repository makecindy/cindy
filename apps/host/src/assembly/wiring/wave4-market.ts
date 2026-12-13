import type { SharedWiringServices } from './services.js';

export type Wave4MarketServices = Pick<SharedWiringServices, never>;

export function wireWave4Market(_ports: Wave4MarketServices) {
  return {};
}
