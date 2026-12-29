import type { SharedWiringServices } from './services.js';

export type CatalogsCredentialsServices = Pick<SharedWiringServices, never>;

export function wireCatalogsCredentials(_ports: CatalogsCredentialsServices) {
  return {};
}
