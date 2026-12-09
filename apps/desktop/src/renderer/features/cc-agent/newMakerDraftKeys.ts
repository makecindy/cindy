export const NEW_MAKER_DRAFT_KEY = '__new_maker_draft__';
export const REMOTE_NEW_MAKER_DRAFT_PREFIX = '__new_maker_draft__:remote:';

export function remoteNewMakerDraftKey(deviceId: string): string {
  return `${REMOTE_NEW_MAKER_DRAFT_PREFIX}${deviceId}`;
}

export function parseRemoteNewMakerDraftKey(key: string): string | null {
  if (!key.startsWith(REMOTE_NEW_MAKER_DRAFT_PREFIX)) return null;
  const deviceId = key.slice(REMOTE_NEW_MAKER_DRAFT_PREFIX.length);
  return deviceId.length > 0 ? deviceId : null;
}
