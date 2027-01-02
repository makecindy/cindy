import { Platform, StyleSheet } from 'react-native';
import { radius, type ThemeColors } from '@/theme/tokens';

export function deviceInformationCardBorder(colors: ThemeColors) {
  return {
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: Platform.OS === 'android' ? 1 : StyleSheet.hairlineWidth,
  };
}
