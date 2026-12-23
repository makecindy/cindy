import type { TurnPermissionPolicy } from '@cindy/maker-core';

import {
  resolveImBotTurnPermissionPolicy,
  resolveLegacyOwnerCompatTurnPermissionPolicy,
} from '../../policy/executionPolicyBridgeCore.js';

export function createFeishuGroupTurnPermissionPolicy(
  taskId: string,
  isOwner?: boolean,
  scope: 'mutating' | 'destructive' = 'mutating',
): TurnPermissionPolicy {
  const unified = resolveImBotTurnPermissionPolicy({
    channel: 'feishu',
    isOwner,
    chatKind: 'group',
    scope,
    origin: { kind: 'im', channel: 'feishu', taskId },
  });
  return (
    unified ??
    resolveLegacyOwnerCompatTurnPermissionPolicy({
      origin: { kind: 'im', channel: 'feishu', taskId },
      source: 'group',
      scope,
    })
  );
}
