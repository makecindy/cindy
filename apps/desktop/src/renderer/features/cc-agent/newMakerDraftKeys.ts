export const NEW_MAKER_DRAFT_KEY = '__new_maker_draft__';
export const REMOTE_NEW_MAKER_DRAFT_PREFIX = '__new_maker_draft__:remote:';

export function pluginQuestionKey(value: unknown): string | null {
  return typeof value === 'string' && /^__plugin_question__:[0-9a-f-]{36}$/.test(value) ? value : null;
}

export function remoteNewMakerDraftKey(deviceId: string): string {
  return `${REMOTE_NEW_MAKER_DRAFT_PREFIX}${deviceId}`;
}

export function newMakerDraftKeyForDevice(deviceId: string | null | undefined): string {
  const normalized = typeof deviceId === 'string' ? deviceId.trim() : '';
  return normalized ? remoteNewMakerDraftKey(normalized) : NEW_MAKER_DRAFT_KEY;
}

export function parseRemoteNewMakerDraftKey(key: string): string | null {
  if (!key.startsWith(REMOTE_NEW_MAKER_DRAFT_PREFIX)) return null;
  const deviceId = key.slice(REMOTE_NEW_MAKER_DRAFT_PREFIX.length);
  return deviceId.length > 0 ? deviceId : null;
}
