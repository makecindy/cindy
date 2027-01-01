import type { PermissionMode, TurnPermissionOrigin, TurnPermissionPolicy } from '@cindy/maker-core';
import {
  adaptImBotToExecutionSubject,
  adaptPeerInboxToExecutionSubject,
  adaptSharedTaskToExecutionSubject,
  assertSealedExecutionSubject,
  deriveExecutionActor,
  evaluateTurnExecutionPolicy,
  isExternalAutoReviewRequester,
  requiresUnattachedExternalMemoryGuard,
  resolveHostExecutionSubject,
  resolveImTurnEffectivePermissionMode,
  type ExecutionActor,
  type ExecutionSubject,
  type ForceConfirmProfile,
  type ImBotAdapterInput,
  type SelfZoneOutlet,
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

function toPermissionMode(mode: string | null | undefined): PermissionMode | null {
  if (
    mode === 'ask'
    || mode === 'acceptEdits'
    || mode === 'auto'
    || mode === 'bypassPermissions'
    || mode === 'plan'
    || mode === 'default'
  ) {
    return mode;
  }
  return null;
}

export function resolveImBotTurnEffectivePermissionMode(
  input: ImBotAdapterInput & { readonly basePermissionMode?: string | null },
): PermissionMode | null {
  const resolved = resolveImTurnEffectivePermissionMode(adaptImBotToExecutionSubject(input), {
    basePermissionMode: input.basePermissionMode,
    configuredPermissionMode: input.configuredPermissionMode,
    guestCapped: input.guestCapped,
  });
  return toPermissionMode(resolved) ?? toPermissionMode(input.basePermissionMode);
}

export function shouldBlockImBotGuestMemoryWithoutTurnPolicy(
  input: ImBotAdapterInput & { readonly taskPermissionMode?: string | null },
): boolean {
  const subject = adaptImBotToExecutionSubject(input);
  const evaluation = evaluateTurnExecutionPolicy(subject, {
    taskPermissionMode: input.taskPermissionMode,
    guestCapped: input.guestCapped,
  });
  return requiresUnattachedExternalMemoryGuard(subject, evaluation);
}

export function resolveImBotExecutionActor(
  input: ImBotAdapterInput & { readonly turnPolicy?: TurnPermissionPolicy },
): ExecutionActor {
  const isOwner = input.isOwner === true
    ? true
    : input.isOwner === false
      || input.guestCapped === true
      || isExternalAutoReviewRequester(input.turnPolicy?.autoReviewContext)
      ? false
      : undefined;
  return deriveExecutionActor(adaptImBotToExecutionSubject({ ...input, isOwner }));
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
export interface TurnActorResolutionInput {
  readonly sessionId?: string;
  readonly sharedTaskGuest?: boolean;
  readonly peerInboxGuest?: boolean;
  readonly feishuGuest?: boolean;
  readonly channelGuest?: boolean;
  readonly turnPolicyRequesterAuthority?: 'owner' | 'guest' | 'unknown';
  readonly originKind?: string;
  readonly autoResume?: boolean;
  readonly companion?: boolean;
  readonly sourcePlugin?: boolean;
  readonly forwardedRequest?: boolean;
  readonly fromMobileClient?: boolean;
}

export function resolveExecutionActorFromTurnContext(
  input: TurnActorResolutionInput,
): ExecutionActor {
  if (input.sharedTaskGuest) {
    return deriveExecutionActor(
      adaptSharedTaskToExecutionSubject({ isSharedGuestTurn: true, sessionId: input.sessionId }),
    );
  }
  if (input.peerInboxGuest) {
    return deriveExecutionActor(
      adaptPeerInboxToExecutionSubject({ sessionId: input.sessionId }),
    );
  }
  if (input.feishuGuest) {
    return deriveExecutionActor(
      adaptImBotToExecutionSubject({
        channel: 'feishu',
        isOwner: false,
        chatKind: 'group',
        sessionId: input.sessionId,
      }),
    );
  }
  if (input.channelGuest || input.turnPolicyRequesterAuthority === 'guest') {
    return deriveExecutionActor(
      adaptImBotToExecutionSubject({
        channel: 'generic',
        isOwner: false,
        chatKind: 'group',
        sessionId: input.sessionId,
      }),
    );
  }
  if (input.turnPolicyRequesterAuthority === 'unknown') {
    return deriveExecutionActor(
      resolveHostExecutionSubject({
        outlet: 'desktop',
        accountScopeActive: false,
        sessionId: input.sessionId,
      }),
    );
  }
  let outlet: SelfZoneOutlet = input.fromMobileClient ? 'mobile' : 'desktop';
  if (input.originKind === 'scheduler') {
    outlet = 'scheduler';
  } else if (input.autoResume) {
    outlet = 'session-handoff';
  } else if (input.sourcePlugin) {
    outlet = 'plugin-task';
  } else if (
    input.originKind === 'orca'
    || input.originKind === 'goal'
    || input.forwardedRequest
  ) {
    outlet = 'session-handoff';
  } else if (input.companion) {
    outlet = 'companion';
  }
  return deriveExecutionActor(
    resolveHostExecutionSubject({
      outlet,
      accountScopeActive: true,
      sessionId: input.sessionId,
    }),
  );
}
