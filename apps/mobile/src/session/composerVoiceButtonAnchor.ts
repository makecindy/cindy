import { spacing } from '@/theme/tokens';

export const MOBILE_COMPOSER_CONTROL_SIZE = 34;
export const MOBILE_COMPOSER_TOOL_GAP = 6;
export const MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT = spacing.md;
export const MOBILE_COMPOSER_VOICE_ANCHOR_CARD_BOTTOM = spacing.sm;

export interface MobileComposerVoiceButtonPlacement {
  floating: boolean;
  inline: boolean;
}

export function resolveMobileComposerVoiceButtonPlacement(input: {
  hasTrailingAction: boolean;
}): MobileComposerVoiceButtonPlacement {
  return {
    floating: input.hasTrailingAction,
    inline: !input.hasTrailingAction,
  };
}

export type MobileComposerVoiceButtonAnchorStyle = {
  position: 'absolute';
  right: number;
  top: 0;
  bottom: 0;
  paddingBottom: number;
  justifyContent: 'center' | 'flex-end';
  alignItems: 'flex-end';
  zIndex: number;
};

export function resolveMobileComposerVoiceButtonAnchorStyle(input: {
  cardLayout: boolean;
  floating: boolean;
}): MobileComposerVoiceButtonAnchorStyle {
  const right = input.floating
    ? MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT + MOBILE_COMPOSER_CONTROL_SIZE + MOBILE_COMPOSER_TOOL_GAP
    : MOBILE_COMPOSER_VOICE_ANCHOR_RIGHT;

  return {
    position: 'absolute',
    right,
    top: 0,
    bottom: 0,
    paddingBottom: input.cardLayout ? MOBILE_COMPOSER_VOICE_ANCHOR_CARD_BOTTOM : 0,
    justifyContent: input.cardLayout ? 'flex-end' : 'center',
    alignItems: 'flex-end',
    zIndex: 2,
  };
}
