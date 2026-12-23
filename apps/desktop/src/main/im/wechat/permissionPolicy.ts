import type { TurnPermissionPolicy } from '@cindy/maker-core';

import {
  resolveImBotTurnPermissionPolicy,
  resolveLegacyOwnerCompatTurnPermissionPolicy,
} from '../../policy/executionPolicyBridgeCore.js';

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
  const unified = resolveImBotTurnPermissionPolicy({
    channel: 'wechat',
    isOwner: options?.isOwner,
    chatKind: 'direct',
    confirmationTimeoutMs: WECHAT_INTERACTION_CONFIRM_TIMEOUT_MS,
    onInteractionStateChange: options?.onInteractionStateChange,
    origin: { kind: 'im', channel: 'wechat', taskId },
  });
  return (
    unified ??
    resolveLegacyOwnerCompatTurnPermissionPolicy({
      origin: { kind: 'im', channel: 'wechat', taskId },
      source: 'direct',
      scope: 'destructive',
      confirmationTimeoutMs: WECHAT_INTERACTION_CONFIRM_TIMEOUT_MS,
      onInteractionStateChange: options?.onInteractionStateChange,
    })
  );
}
