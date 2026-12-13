import type { SharedWiringServices } from './services.js';

export type ImConnectionsServices = Pick<SharedWiringServices, never>;

export function wireImConnections(_ports: ImConnectionsServices) {
  return {};
}
