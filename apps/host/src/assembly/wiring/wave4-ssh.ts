import type { SharedWiringServices } from './services.js';

export type Wave4SshServices = Pick<SharedWiringServices, never>;

export function wireWave4Ssh(_ports: Wave4SshServices) {
  return {};
}
