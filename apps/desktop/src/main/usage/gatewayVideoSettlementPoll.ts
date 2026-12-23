import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { fetchGatewayVideoSettlementWith } from './gatewayVideoSettlementPollCore.js';

export {
  VIDEO_SETTLEMENT_MAX_BACKGROUND_ATTEMPTS,
  VIDEO_SETTLEMENT_MAX_QUERY_AGE_MS,
  videoSettlementNextRetryAt,
  videoSettlementRetryDelay,
} from './gatewayVideoSettlementPollCore.js';

export function fetchGatewayVideoSettlement(
  input: Parameters<typeof fetchGatewayVideoSettlementWith>[1],
): ReturnType<typeof fetchGatewayVideoSettlementWith> {
  return fetchGatewayVideoSettlementWith((url, init) => outboundFetch(url, init), input);
}
