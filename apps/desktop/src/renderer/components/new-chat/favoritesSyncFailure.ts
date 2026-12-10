const FAVORITES_UNREACHABLE_CODES = new Set([
  'DEVICE_LINK_NOT_CONNECTED',
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_LINK_DEVICE_UNRESPONSIVE',
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_BUSY',
]);

export function favoritesSyncFailureI18nKey(
  errorCode: string | null | undefined,
): 'newChat.modelSelector.unified.favoritesSyncFailedUnreachable' | 'newChat.modelSelector.unified.favoritesSyncFailed' {
  return errorCode && FAVORITES_UNREACHABLE_CODES.has(errorCode)
    ? 'newChat.modelSelector.unified.favoritesSyncFailedUnreachable'
    : 'newChat.modelSelector.unified.favoritesSyncFailed';
}
