import { feishuLaneIdentityOf } from '../hook-control/providerRouting.js';
import type { ChannelToolScope } from '../im/shared/channelToolScope.js';
import type { FeishuOutboundPlacement } from './imOutboundMcpServer.js';

export function feishuOutboundPlacementOf(scope: ChannelToolScope | null): FeishuOutboundPlacement | undefined {
  if (scope?.channel !== 'hook' || scope.hookSource !== 'feishu' || !scope.feishuPlacementRequestId || !scope.feishuPlacementChatId) return;
  const identity = feishuLaneIdentityOf(scope.laneUserId);
  if (identity) return {
    appId: identity.appId, openId: identity.openId,
    requestId: scope.feishuPlacementRequestId, chatId: scope.feishuPlacementChatId,
  };
}
