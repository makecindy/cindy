import type { ViewStyle } from 'react-native';

export const mobileInteractionStyles = {
  pressed: { opacity: 0.72 },
} as const satisfies Record<string, ViewStyle>;
