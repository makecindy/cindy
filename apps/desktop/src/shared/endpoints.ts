import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

function injectedEndpoint(value: string | undefined): string {
  return value?.trim().replace(/\/+$/, '') ?? '';
}

export const ENDPOINT_MANIFEST_BASE_URL = injectedEndpoint(
  import.meta.env.VITE_ENDPOINT_MANIFEST_BASE_URL,
);

export const ENDPOINT_MANIFEST_PEER_BASE_URL = injectedEndpoint(
  import.meta.env.VITE_ENDPOINT_MANIFEST_PEER_BASE_URL,
);

export const TAPDB_EVENT_URL_BY_REGION: Readonly<Record<CindyRegion, string>> = Object.freeze({
  cn: 'https://e.tapdb.com/event',
  global: 'https://e.tapdb.ap-sg.tapapis.com/event',
  dev: 'https://e.tapdb.com/event',
});
