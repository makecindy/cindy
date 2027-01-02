import type { TurnPermissionPolicy } from '@cindy/maker-core';

import { resolveImBotTurnPermissionPolicy } from '../../policy/executionPolicyBridgeCore.js';

export function createFeishuGroupTurnPermissionPolicy(
  taskId: string,
  isOwner?: boolean,
  scope: 'mutating' | 'destructive' = 'mutating',
): TurnPermissionPolicy | undefined {
  return resolveImBotTurnPermissionPolicy({
    channel: 'feishu',
    isOwner,
    chatKind: 'group',
    scope,
    origin: { kind: 'im', channel: 'feishu', taskId },
  });
}
