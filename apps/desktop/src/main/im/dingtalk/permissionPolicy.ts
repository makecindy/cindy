import type { TurnPermissionPolicy } from '@cindy/maker-core';

import {
  resolveImBotTurnPermissionPolicy,
  resolveLegacyOwnerCompatTurnPermissionPolicy,
} from '../../policy/executionPolicyBridgeCore.js';

export function createDingTalkTurnPermissionPolicy(taskId: string, isOwner?: boolean): TurnPermissionPolicy {
  const unified = resolveImBotTurnPermissionPolicy({
    channel: 'dingtalk',
    isOwner,
    chatKind: 'group',
    origin: { kind: 'im', channel: 'dingtalk', taskId },
  });
  return (
    unified ??
    resolveLegacyOwnerCompatTurnPermissionPolicy({
      origin: { kind: 'im', channel: 'dingtalk', taskId },
      source: 'group',
      scope: 'destructive',
    })
  );
}
