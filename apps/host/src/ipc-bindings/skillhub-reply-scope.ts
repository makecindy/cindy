import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';

const skillhubWriteChannels = new Set([
  'skillhub:delete-published',
  'skillhub:set-published-visibility',
]);

export function withSkillhubWriteReplyScope(
  canPublish: () => boolean,
  captureOtherScope: (channel: string) => (() => boolean) | undefined,
) {
  return (channel: string): (() => boolean) | undefined => {
    if (!skillhubWriteChannels.has(channel)) return captureOtherScope(channel);
    const owner = activeOwnerScopeKey();
    return () => owner === activeOwnerScopeKey() && canPublish();
  };
}
