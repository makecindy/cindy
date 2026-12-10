import type { ReactNode } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';

export interface LoginNativeButtonProps {
  label: string;
  accessibilityLabel?: string;
  onPress?: () => void;
  disabled?: boolean;
  busy?: boolean;
  testID?: string;
  width?: number;
  height: number;
  fontSize: number;
  style?: StyleProp<ViewStyle>;
  variant?: 'primary' | 'secondary' | 'text' | 'circle';
  subtitle?: string;
  children?: ReactNode;
  trailingArtwork?: ReactNode;
  content?: ReactNode;
  showLabel?: boolean;
  selected?: boolean;
  artworkSize?: number;
}

export const hasNativeLoginButtons = false;
export function LoginNativeButton(_props: LoginNativeButtonProps) { return null; }
