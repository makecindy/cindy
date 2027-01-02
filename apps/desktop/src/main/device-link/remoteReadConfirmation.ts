import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
  type DataOwnerBroadcastScope,
} from './broadcast-tap.js';

type RemoteCompletionDismisser = (
  sessionId: string,
  deviceId: string,
  completionToken: string,
  owner?: DataOwnerBroadcastScope,
) => void;

let dismissRemoteCompletion: RemoteCompletionDismisser = () => {};
let markRemoteCompletionConfirmed: RemoteCompletionDismisser = () => {};
type ConfirmedRemoteCompletionDismisser = (sessionId: string, deviceId: string, completionToken: string, owner?: DataOwnerBroadcastScope) => boolean;
let dismissConfirmedRemoteCompletion: ConfirmedRemoteCompletionDismisser = () => false;

export function hasValidRemoteReadOwnerScope(
  scope: DataOwnerBroadcastScope | undefined,
): scope is DataOwnerBroadcastScope {
  if (!scope) return false;
  if (typeof scope.ownerScopeKey === 'string' && scope.ownerScopeKey.length > 0) return true;
  return Boolean(
    scope.ownerStamp &&
    typeof scope.ownerStamp.dataOwnerId === 'string' &&
    scope.ownerStamp.dataOwnerId.length > 0 &&
    Number.isSafeInteger(scope.ownerStamp.ownerGeneration) &&
    scope.ownerStamp.ownerGeneration > 0,
  );
}

export function setRemoteCompletionDismisser(dismisser: RemoteCompletionDismisser): void {
  dismissRemoteCompletion = dismisser;
}

export function setRemoteCompletionConfirmedMarker(marker: RemoteCompletionDismisser): void {
  markRemoteCompletionConfirmed = marker;
}

export function setRemoteConfirmedCompletionDismisser(dismisser: ConfirmedRemoteCompletionDismisser): void {
  dismissConfirmedRemoteCompletion = dismisser;
}

export async function forwardRemoteReadReceipt(input: {
  deviceId: unknown;
  args: unknown;
  assertTrusted: () => void;
  isForeground: () => boolean;
  forward: (args: unknown) => Promise<unknown>;
  captureOwner?: () => DataOwnerBroadcastScope;
  isOwnerCurrent?: (owner: DataOwnerBroadcastScope) => boolean;
}): Promise<unknown> {
  const { deviceId, args } = input;
  if (process.platform !== 'win32' || typeof deviceId !== 'string' || !Array.isArray(args) || args.length !== 4) {
    return input.forward(args);
  }
  const [sessionId, intent, completionToken, options] = args as unknown[];
  const opts = options as { reportCleared?: unknown; confirmDeferred?: unknown } | null;
  if (typeof sessionId !== 'string' || intent !== 'passive' || typeof completionToken !== 'string' || !completionToken) {
    return input.forward(args);
  }
  if (opts?.confirmDeferred === true) {
    input.assertTrusted();
    const captureOwner = input.captureOwner ?? captureDataOwnerBroadcastScope;
    const isOwnerCurrent = input.isOwnerCurrent ?? isDataOwnerBroadcastScopeCurrent;
    const owner = captureOwner();
    if (!hasValidRemoteReadOwnerScope(owner) || !isOwnerCurrent(owner)) {
      return { cleared: false };
    }
    if (!input.isForeground()) {
      return { cleared: false, deferred: true };
    }
    const dismissed = dismissConfirmedRemoteCompletion(sessionId, deviceId.trim(), completionToken, owner);
    return { cleared: dismissed };
  }
  if (opts?.reportCleared !== true) return input.forward(args);
  input.assertTrusted();
  const captureOwner = input.captureOwner ?? captureDataOwnerBroadcastScope;
  const isOwnerCurrent = input.isOwnerCurrent ?? isDataOwnerBroadcastScopeCurrent;
  const owner = captureOwner();
  if (!hasValidRemoteReadOwnerScope(owner) || !isOwnerCurrent(owner)) {
    return input.forward([sessionId, intent, completionToken]);
  }
  if (!input.isForeground()) {
    return { cleared: false, deferred: true };
  }
  const result = await input.forward(args);
  if (
    (result as { cleared?: unknown } | null | undefined)?.cleared === true &&
    hasValidRemoteReadOwnerScope(owner) &&
    isOwnerCurrent(owner)
  ) {
    if (input.isForeground()) {
      dismissRemoteCompletion(sessionId, deviceId.trim(), completionToken, owner);
      return result;
    }
    markRemoteCompletionConfirmed(sessionId, deviceId.trim(), completionToken, owner);
    return { cleared: true, pendingForegroundDismiss: true };
  }
  return result;
}
