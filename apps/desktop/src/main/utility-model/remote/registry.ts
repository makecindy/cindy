import type { RemoteUtilityTextClient } from './transport.js';

let client: RemoteUtilityTextClient | null = null;

export function setRemoteUtilityTextClient(next: RemoteUtilityTextClient | null): void {
  client = next;
}

export function getRemoteUtilityTextClient(): RemoteUtilityTextClient | null {
  return client;
}
