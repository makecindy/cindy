import type { SharedWiringServices } from './services.js';

export type Wave4ImSettingsServices = Pick<SharedWiringServices, never>;

export function wireWave4ImSettings(_ports: Wave4ImSettingsServices) {
  return {};
}
