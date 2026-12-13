import type { SharedWiringServices } from './services.js';

export type Wave4ModelProvidersServices = Pick<SharedWiringServices, never>;

export function wireWave4ModelProviders(_ports: Wave4ModelProvidersServices) {
  return {};
}
