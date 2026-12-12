import type { AgentEvent } from '@cindy/maker-core';
import {
  GATEWAY_PROXY_TOKEN_INVALID_REASON,
  isCindyGatewayProviderId,
  isGatewayProxyTokenInvalidError,
} from '@cindy/maker-shared/error-redaction';

import { isTerminalTurnErrorEvent } from './sessionTurnActivityTracker.js';

export function isGatewayProxyTokenRecoveryErrorEventForProvider(
  providerId: string | null | undefined,
  event: AgentEvent,
): boolean {
  if (event.type !== 'error' || !isTerminalTurnErrorEvent(event)) return false;
  const data = event.data as { message?: unknown; reason?: unknown } | undefined;
  return (
    isCindyGatewayProviderId(providerId) &&
    (data?.reason === GATEWAY_PROXY_TOKEN_INVALID_REASON ||
      isGatewayProxyTokenInvalidError(typeof data?.message === 'string' ? data.message : ''))
  );
}
