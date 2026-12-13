import type { SharedWiringServices } from './services.js';

export type Wave4MaintenanceServices = Pick<SharedWiringServices, never>;

export function wireWave4Maintenance(_ports: Wave4MaintenanceServices) {
  return {};
}
