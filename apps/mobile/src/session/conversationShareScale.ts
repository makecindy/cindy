export const CONVERSATION_SHARE_DEFAULT_SCALE = 2;
export const CONVERSATION_SHARE_MAX_ENCODE_PIXELS = 6_000_000;
const CONVERSATION_SHARE_MIN_SCALE = 0.25;

export function resolveConversationShareScale(
  width: number,
  height: number,
  maxOutputPixels: number = CONVERSATION_SHARE_MAX_ENCODE_PIXELS,
  maxScale: number = CONVERSATION_SHARE_DEFAULT_SCALE,
): number {
  const area = Math.max(1, width) * Math.max(1, height);
  if (!Number.isFinite(area) || area <= 0 || !(maxOutputPixels > 0)) {
    return maxScale;
  }
  return Math.max(
    CONVERSATION_SHARE_MIN_SCALE,
    Math.min(maxScale, Math.sqrt(maxOutputPixels / area)),
  );
}
