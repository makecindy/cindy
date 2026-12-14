import type { SharedWiringServices } from './services.js';

export type Wave4CredentialsServices = Pick<SharedWiringServices, never>;

export function wireWave4Credentials(_ports: Wave4CredentialsServices) {
  return {};
}
