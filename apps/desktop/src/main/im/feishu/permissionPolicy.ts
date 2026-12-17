import type { TurnPermissionPolicy } from '@cindy/maker-core';

import { channelForceConfirmMutatingToolCall, channelForceConfirmToolCall } from '../shared/channelToolPolicy';

export function createFeishuGroupTurnPermissionPolicy(
  taskId: string,
  isOwner?: boolean,
  scope: 'mutating' | 'destructive' = 'mutating',
): TurnPermissionPolicy {
  return {
    origin: { kind: 'im', channel: 'feishu', taskId },
    autoReviewContext: { requesterAuthority: isOwner === true ? 'owner' : isOwner === false ? 'guest' : 'unknown', source: 'group' },
    confirmationSurface: 'channel',
    confirmationTimeoutMs: 30 * 60 * 1_000,
    forceConfirmToolCall:
      scope === 'destructive' ? channelForceConfirmToolCall : channelForceConfirmMutatingToolCall,
  };
}
