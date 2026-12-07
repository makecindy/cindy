import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';

const skillhubWriteChannels = new Set([
  'skillhub:delete-published',
  'skillhub:set-published-visibility',
]);

export function captureSkillhubWriteReplyScope(channel: string, canPublish: () => boolean): (() => boolean) | undefined {
  if (!skillhubWriteChannels.has(channel)) return undefined;
  const owner = activeOwnerScopeKey();
  return () => owner === activeOwnerScopeKey() && canPublish();
}
