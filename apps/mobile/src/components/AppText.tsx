import type { TextInstance, TextInputInstance } from 'react-native';
import { Text as RNText, TextInput as RNTextInput } from 'react-native';
import type { TextInputProps, TextProps } from 'react-native';
import type { Ref } from 'react';
import { useTheme } from '@/theme/ThemeProvider';
import { MAX_SYSTEM_FONT_SCALE } from '@/theme/tokens';

export const MAX_FONT_SIZE_MULTIPLIER = MAX_SYSTEM_FONT_SCALE;

export function Text({ ref, ...props }: TextProps & { ref?: Ref<TextInstance> }) {
  return <RNText ref={ref} maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER} {...props} />;
}

export function TextInput({ ref, ...props }: TextInputProps & { ref?: Ref<TextInputInstance> }) {
  const { colors } = useTheme();
  return (
    <RNTextInput
      ref={ref}
      cursorColor={colors.inputCaret}
      maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER}
      selectionColor={colors.inputCaret}
      {...props}
    />
  );
}
