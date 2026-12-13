import type { SharedWiringServices } from './services.js';

export type Wave4WorkerLifecycleServices = Pick<SharedWiringServices, never>;

export function wireWave4WorkerLifecycle(_ports: Wave4WorkerLifecycleServices) {
  return {};
}
