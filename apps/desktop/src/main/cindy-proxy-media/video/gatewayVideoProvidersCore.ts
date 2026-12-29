import type { LiziMcpLogger } from '@cindy/mcps';
import type { GatewayHttpAuth } from '../api/gatewayHttp.js';
import { createHappyhorseProvider } from './providers/happyhorse.js';
import { createSeedance25Provider, createSeedanceProvider } from './providers/seedance.js';
import type { VideoProvider } from './types.js';

export interface GatewayVideoProviderOptions {
  baseUrl: string;
  getApiKey: GatewayHttpAuth['getApiKey'];
  fetchImplementation?: typeof fetch;
  logger?: LiziMcpLogger;
}

export function createGatewayVideoProviders(options: GatewayVideoProviderOptions): VideoProvider[] {
  return [
    createSeedanceProvider(options),
    createSeedance25Provider(options),
    createHappyhorseProvider(options),
  ];
}
