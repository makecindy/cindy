import { runOutsideSharedTaskInvokeContext } from '../device-link/invoke-context.js';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop.js';
import { isSharedGuestTurnActive } from '../maker-host/sharedGuestTurnRegistry.js';

export const SHARED_TASK_GUEST_DELEGATION_DENIED = {
  ok: false as const,
  errorCode: 'PERMISSION_DENIED' as const,
  message: 'A shared session guest sent input in this turn, and the task owner has not allowed guests to delegate work to other sessions. Do not retry. Tell the user the task owner can turn on "Let Guests Delegate to Other Sessions" in Settings > Share Session.',
};

export interface SharedTaskDispatchPolicy {
  isGuestTurn(sessionId: string | undefined): boolean;
  guestsMayDelegate(): boolean;
}

export function sharedTaskGuestsMayDelegate(): boolean {
  return readDeviceLinkSettings().sharedTaskGuestDelegation === true;
}

const defaultPolicy: SharedTaskDispatchPolicy = {
  isGuestTurn: isSharedGuestTurnActive,
  guestsMayDelegate: sharedTaskGuestsMayDelegate,
};

export function runAgentDispatchAsOwner<P, R>(
  dispatcherOf: (params: P) => string | undefined,
  send: (params: P) => Promise<R>,
): (params: P) => Promise<R> {
  return async (params) => dispatcherOf(params) ? runOutsideSharedTaskInvokeContext(() => send(params)) : send(params);
}

export function guardSharedTaskDispatch<P, R>(
  dispatcherOf: (params: P) => string | undefined,
  send: (params: P) => Promise<R>,
  policy: SharedTaskDispatchPolicy = defaultPolicy,
): (params: P) => Promise<R | typeof SHARED_TASK_GUEST_DELEGATION_DENIED> {
  const dispatchAsOwner = runAgentDispatchAsOwner(dispatcherOf, send);
  return async (params) => {
    if (policy.isGuestTurn(dispatcherOf(params)) && !policy.guestsMayDelegate()) return SHARED_TASK_GUEST_DELEGATION_DENIED;
    return dispatchAsOwner(params);
  };
}
