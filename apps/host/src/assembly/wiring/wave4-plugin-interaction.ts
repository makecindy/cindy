import type { SharedWiringServices } from './services.js';

export type Wave4PluginInteractionServices = Pick<SharedWiringServices, never>;

export function wireWave4PluginInteraction(_ports: Wave4PluginInteractionServices) {
  return {};
}
