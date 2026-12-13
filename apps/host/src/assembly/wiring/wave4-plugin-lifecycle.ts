import type { SharedWiringServices } from './services.js';

export type Wave4PluginLifecycleServices = Pick<SharedWiringServices, never>;

export function wireWave4PluginLifecycle(_ports: Wave4PluginLifecycleServices) {
  return {};
}
