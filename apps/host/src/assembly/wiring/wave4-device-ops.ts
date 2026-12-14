import type { SharedWiringServices } from './services.js';

export type Wave4DeviceOpsServices = Pick<SharedWiringServices, never>;

export function wireWave4DeviceOps(_ports: Wave4DeviceOpsServices) {
  return {};
}
