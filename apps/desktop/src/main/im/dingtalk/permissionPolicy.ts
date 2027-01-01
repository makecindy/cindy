import type { TurnPermissionPolicy } from '@cindy/maker-core';

import { resolveImBotTurnPermissionPolicy } from '../../policy/executionPolicyBridgeCore.js';

export function createDingTalkTurnPermissionPolicy(
  taskId: string,
  isOwner?: boolean,
): TurnPermissionPolicy | undefined {
  return resolveImBotTurnPermissionPolicy({
    channel: 'dingtalk',
    isOwner,
    chatKind: 'group',
    origin: { kind: 'im', channel: 'dingtalk', taskId },
  });
}
