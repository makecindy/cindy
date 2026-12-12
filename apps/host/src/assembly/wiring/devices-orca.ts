import type { SharedWiringServices } from './services.js';

export type DevicesOrcaServices = Pick<SharedWiringServices, never>;

export function wireDevicesOrca(_ports: DevicesOrcaServices) {
  return {};
}
