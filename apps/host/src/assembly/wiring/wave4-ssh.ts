import type { SharedWiringServices } from './services.js';

export type Wave4SshServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4Ssh(ports: Wave4SshServices) {
  return {
    wave4SshOwner: (request: Parameters<Wave4SshServices['captureWave4']>[0]) => ports.captureWave4(request),
  };
}
