import type { RemoteUtilityResponse } from '@cindy/device-link';
import type { UtilityTextRequestOptions } from '../oneShotCandidatesCore.js';
import type { UtilityTextResult } from '../../../shared/utilityTextResult.js';
import type { RemoteAuxiliaryRoute } from '../../../shared/remoteAuxiliaryModelRef.js';

export interface RemoteUtilityTextTransport {
  backgroundInvoke(
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ): Promise<{ ok: boolean; result?: unknown }>;
  invokeOnExistingLink(
    deviceId: string,
    channel: string,
    args: unknown[],
    options: { preSend: () => void },
  ): Promise<{ ok: boolean; result?: unknown }>;
  linkCloseEpoch(deviceId: string): number;
}

export interface RemoteUtilityTextClient {
  readCapabilities(deviceId: string): Promise<Extract<RemoteUtilityResponse, { op: 'caps' }> | null>;
  request(route: RemoteAuxiliaryRoute, prompt: string, opts?: UtilityTextRequestOptions): Promise<UtilityTextResult>;
}
