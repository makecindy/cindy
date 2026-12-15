import type { SharedWiringServices } from './services.js';

export type Wave4CredentialsServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4Credentials(ports: Wave4CredentialsServices) {
  return { captureCredentialsRequest: (req: Parameters<Wave4CredentialsServices['captureWave4']>[0]) => ports.captureWave4(req) };
}
