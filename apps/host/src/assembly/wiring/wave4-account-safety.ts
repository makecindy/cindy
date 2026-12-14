import type { SharedWiringServices } from './services.js';

export type Wave4AccountSafetyServices = Pick<SharedWiringServices, never>;

export function wireWave4AccountSafety(_ports: Wave4AccountSafetyServices) {
  return {};
}
