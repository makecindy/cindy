import type { SharedWiringServices } from './services.js';

export type PluginOperationsServices = Pick<SharedWiringServices, never>;

export function wirePluginOperations(_ports: PluginOperationsServices) {
  return {};
}
