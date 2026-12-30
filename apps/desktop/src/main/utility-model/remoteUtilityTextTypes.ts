import type { CatalogModelPinRoute } from '../../shared/catalogModelPin.js';
import type { UtilityTextAttemptReason } from '../../shared/utilityTextResult.js';

export type RemoteUtilityRoute = CatalogModelPinRoute & { agentDeviceId: string };

export interface RemoteUtilityTextOptions {
  signal: AbortSignal;
  timeoutMs: number;
  beforeDispatch(): Promise<boolean>;
  systemPrompt?: string;
  responseInstructions?: string;
  maxTokens?: number;
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  disableReasoning?: boolean;
}

export type RemoteUtilityTextReply =
  | { ok: true; text: string }
  | ({ ok: false; status: 'skipped' | 'failed'; quotaExhausted?: true } & (
    | { reason: 'http_error'; httpStatus: number }
    | { reason: Exclude<UtilityTextAttemptReason, 'http_error'>; httpStatus?: never }
  ));

export type RemoteUtilityRouteStatus = 'ready' | 'unknown' | 'offline' | 'missing' | 'provider_disabled';

export interface RemoteUtilityRouteDescription {
  status: RemoteUtilityRouteStatus;
  modelName: string;
  sourceName: string;
}

export function isRemoteUtilityRoute(route: CatalogModelPinRoute): route is RemoteUtilityRoute {
  return !!route.agentDeviceId;
}
