import { lineHeight, spacing, typeScale } from '@/theme/tokens';

export const COMPOSER_TEXT_FONT_SIZE = typeScale.bodySmall;
export const COMPOSER_TEXT_LINE_HEIGHT = lineHeight.body;
export const COMPOSER_TEXT_HORIZONTAL_PADDING = spacing.xs;
export const COMPOSER_TEXT_VERTICAL_PADDING = 3;
export const COMPOSER_TEXT_OPTICAL_OFFSET_Y = 3;

export type ComposerTextPlatform = 'ios' | 'android' | 'default';

export interface ComposerTextPadding {
  bottom: number;
  top: number;
}

export function composerTextPaddingForPlatform(
  platform: ComposerTextPlatform,
  options: { optical?: boolean } = {},
): ComposerTextPadding {
  const opticalOffset = options.optical !== false && platform === 'ios'
    ? COMPOSER_TEXT_OPTICAL_OFFSET_Y
    : 0;
  return {
    bottom: COMPOSER_TEXT_VERTICAL_PADDING - opticalOffset,
    top: COMPOSER_TEXT_VERTICAL_PADDING + opticalOffset,
  };
}

export const COMPOSER_TEXT_GEOMETRIC_PADDING = composerTextPaddingForPlatform('default');

const iosComposerTextPadding = composerTextPaddingForPlatform('ios');
export const COMPOSER_TEXT_PADDING_TOP = iosComposerTextPadding.top;
export const COMPOSER_TEXT_PADDING_BOTTOM = iosComposerTextPadding.bottom;

export const COMPOSER_SINGLE_LINE_HEIGHT =
  COMPOSER_TEXT_LINE_HEIGHT + COMPOSER_TEXT_PADDING_TOP + COMPOSER_TEXT_PADDING_BOTTOM;

export const COMPOSER_TEXT_STYLE = {
  fontSize: COMPOSER_TEXT_FONT_SIZE,
  lineHeight: COMPOSER_TEXT_LINE_HEIGHT,
};
