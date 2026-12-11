import type { TurnPermissionPolicy } from '@cindy/maker-core';

import { channelForceConfirmToolCall } from '../shared/channelToolPolicy';

export const WECHAT_TURN_PERMISSION_POLICY_UNSUPPORTED =
  'TURN_PERMISSION_POLICY_UNSUPPORTED';

export const WECHAT_INTERACTION_CONFIRM_TIMEOUT_MS = 30 * 60 * 1_000;

export function createWechatTurnPermissionPolicy(
  taskId: string,
  options?: {
    isOwner?: boolean;
    onInteractionStateChange?: TurnPermissionPolicy['onInteractionStateChange'];
  },
): TurnPermissionPolicy {
  return {
    origin: { kind: 'im', channel: 'wechat', taskId },
    autoReviewContext: {
      requesterAuthority: options?.isOwner === true ? 'owner' : options?.isOwner === false ? 'guest' : 'unknown',
      source: 'direct',
    },
    confirmationSurface: 'channel',
    confirmationTimeoutMs: WECHAT_INTERACTION_CONFIRM_TIMEOUT_MS,
    ...(options?.onInteractionStateChange
      ? { onInteractionStateChange: options.onInteractionStateChange }
      : {}),
    forceConfirmToolCall: channelForceConfirmToolCall,
  };
}
