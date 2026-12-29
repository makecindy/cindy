import { resolveUserBubbleColors } from './protocol.generated';
export { USER_BUBBLE_PRESETS, bubbleHueColor, parseUserBubblePreference } from './protocol.generated';

export function bubblePalette(value, dark, textColors) {
  return resolveUserBubbleColors(value, dark ? 'dark' : 'light', textColors);
}
