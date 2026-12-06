import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';

const skillhubWriteChannels = new Set([
  'skillhub:delete-published',
  'skillhub:set-published-visibility',
]);

/**
 * A publication write changes remote and local state. Its success reply must be
 * re-checked in the same synchronous section that writes it, so an account switch or a
 * profile hold after the binding returned cannot deliver the previous owner's success.
 */
export function captureSkillhubWriteReplyScope(
  channel: string,
  profileHoldGeneration: () => number,
): (() => boolean) | undefined {
  if (!skillhubWriteChannels.has(channel)) return undefined;
  const owner = activeOwnerScopeKey();
  const hold = profileHoldGeneration();
  return () => owner === activeOwnerScopeKey() && hold === profileHoldGeneration();
}
