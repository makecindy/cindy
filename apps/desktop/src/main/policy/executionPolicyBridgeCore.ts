import type { TurnPermissionOrigin, TurnPermissionPolicy } from '@cindy/maker-core';
import {
  adaptImBotToExecutionSubject,
  adaptPeerInboxToExecutionSubject,
  adaptSharedTaskToExecutionSubject,
  assertSealedExecutionSubject,
  evaluateTurnExecutionPolicy,
  type ExecutionSubject,
  type ForceConfirmProfile,
  type ImBotAdapterInput,
  type TurnPolicyEvaluation,
} from '@cindy/maker-shared/execution-policy';

import {
  channelForceConfirmMutatingToolCall,
  channelForceConfirmToolCall,
  channelGuestForceConfirmMutatingToolCall,
  channelGuestForceConfirmToolCall,
  sharedTaskGuestForceConfirmToolCall,
} from '../im/shared/channelToolPolicy.js';

export function resolveCanonicalForceConfirmToolCall(
  profile: ForceConfirmProfile,
): TurnPermissionPolicy['forceConfirmToolCall'] | undefined {
  switch (profile) {
    case 'none':
      return undefined;
    case 'destructive':
      return channelForceConfirmToolCall;
    case 'mutating':
      return channelForceConfirmMutatingToolCall;
    case 'guest-destructive':
      return channelGuestForceConfirmToolCall;
    case 'guest-mutating':
      return channelGuestForceConfirmMutatingToolCall;
    case 'guest-memory-only':
      return sharedTaskGuestForceConfirmToolCall;
  }
}

export interface MaterializedTurnPolicyOptions {
  readonly origin: TurnPermissionOrigin;
  readonly taskPermissionMode?: string | null;
  readonly guestCapped?: boolean;
  readonly onInteractionStateChange?: TurnPermissionPolicy['onInteractionStateChange'];
}

export function materializeTurnPermissionPolicy(
  subject: ExecutionSubject,
  options: MaterializedTurnPolicyOptions,
): TurnPermissionPolicy | undefined {
  assertSealedExecutionSubject(subject);
  const evaluated = evaluateTurnExecutionPolicy(subject, {
    taskPermissionMode: options.taskPermissionMode,
    guestCapped: options.guestCapped,
  });
  if (!evaluated.attachTurnPolicy) return undefined;
  const forceConfirmToolCall = resolveCanonicalForceConfirmToolCall(evaluated.forceConfirmProfile);
  if (!forceConfirmToolCall) return undefined;
  return {
    origin: options.origin,
    ...(evaluated.autoReviewContext
      ? {
          autoReviewContext: {
            requesterAuthority: evaluated.autoReviewContext.requesterAuthority,
            source: evaluated.autoReviewContext.source,
          },
        }
      : {}),
    confirmationSurface: evaluated.confirmationSurface,
    ...(evaluated.confirmationTimeoutMs !== undefined
      ? { confirmationTimeoutMs: evaluated.confirmationTimeoutMs }
      : {}),
    ...(options.onInteractionStateChange
      ? { onInteractionStateChange: options.onInteractionStateChange }
      : {}),
    forceConfirmToolCall,
  };
}

export function shouldHardDenyChannelDestructive(
  subject: ExecutionSubject,
  taskPermissionMode?: string | null,
): boolean {
  assertSealedExecutionSubject(subject);
  return evaluateTurnExecutionPolicy(subject, { taskPermissionMode }).hardDenyDestructive;
}

export function evaluateImBotTurn(
  input: ImBotAdapterInput & { readonly taskPermissionMode?: string | null },
): TurnPolicyEvaluation {
  return evaluateTurnExecutionPolicy(adaptImBotToExecutionSubject(input), {
    taskPermissionMode: input.taskPermissionMode,
    guestCapped: input.guestCapped,
  });
}

export function resolveImBotTurnPermissionPolicy(
  input: ImBotAdapterInput & {
    readonly origin: TurnPermissionOrigin;
    readonly taskPermissionMode?: string | null;
    readonly onInteractionStateChange?: TurnPermissionPolicy['onInteractionStateChange'];
  },
): TurnPermissionPolicy | undefined {
  const subject = adaptImBotToExecutionSubject(input);
  return materializeTurnPermissionPolicy(subject, {
    origin: input.origin,
    taskPermissionMode: input.taskPermissionMode,
    guestCapped: input.guestCapped,
    onInteractionStateChange: input.onInteractionStateChange,
  });
}

export function resolvePeerInboxTurnPermissionPolicy(messageId: string): TurnPermissionPolicy {
  const subject = adaptPeerInboxToExecutionSubject();
  return materializeTurnPermissionPolicy(subject, {
    origin: { kind: 'im', channel: 'cindy', taskId: messageId },
  })!;
}

export function resolveSharedTaskGuestTurnPermissionPolicy(): TurnPermissionPolicy {
  const subject = adaptSharedTaskToExecutionSubject({ isSharedGuestTurn: true });
  return materializeTurnPermissionPolicy(subject, {
    origin: { kind: 'desktop' },
  })!;
}
