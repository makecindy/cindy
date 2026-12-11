export type SendScopeReason =
  | 'aborted'
  | 'boundary-pending'
  | 'owner-unset'
  | 'owner-changed'
  | 'generation-changed'
  | 'sender-destroyed'
  | 'frame-missing'
  | 'frame-detached'
  | 'frame-changed'
  | 'window-missing'
  | 'window-destroyed';

export interface SendScopeProbe {
  aborted: boolean;
  boundaryPending: boolean;
  ownerDataOwnerId: string | null;
  ownerGeneration: number;
  currentDataOwnerId: string | null;
  currentGeneration: number;
  senderDestroyed: boolean;
  frameMissing: boolean;
  frameDetached: boolean;
  frameIsMainFrame: boolean;
  windowMissing: boolean;
  windowDestroyed: boolean;
}

export function resolveSendScopeReason(probe: SendScopeProbe): SendScopeReason | null {
  if (probe.aborted) return 'aborted';
  if (probe.boundaryPending) return 'boundary-pending';
  if (!probe.ownerDataOwnerId) return 'owner-unset';
  if (probe.currentDataOwnerId !== probe.ownerDataOwnerId) return 'owner-changed';
  if (probe.currentGeneration !== probe.ownerGeneration) return 'generation-changed';
  if (probe.senderDestroyed) return 'sender-destroyed';
  if (probe.frameMissing) return 'frame-missing';
  if (probe.frameDetached) return 'frame-detached';
  if (!probe.frameIsMainFrame) return 'frame-changed';
  if (probe.windowMissing) return 'window-missing';
  if (probe.windowDestroyed) return 'window-destroyed';
  return null;
}

export function sendScopeReasonI18nKey(reason: SendScopeReason): string {
  return reason === 'aborted'
    ? 'deviceLinkSendScope.cancelled'
    : 'deviceLinkSendScope.invalid';
}
