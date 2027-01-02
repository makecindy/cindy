import {
  KeyboardAvoidingView,
  Platform,
  View,
  type KeyboardAvoidingViewProps,
} from 'react-native';
import type { MobileKeyboardState } from '@/session/useMobileKeyboardState';

interface ComposerKeyboardAvoidingViewProps extends KeyboardAvoidingViewProps {
  keyboard: MobileKeyboardState;
  bottomInset?: number;
}

export function ComposerKeyboardAvoidingView({
  keyboard,
  bottomInset = 0,
  behavior,
  keyboardVerticalOffset = 0,
  enabled = true,
  contentContainerStyle,
  style,
  ...props
}: ComposerKeyboardAvoidingViewProps) {
  if (Platform.OS === 'ios') {
    const paddingBottom =
      enabled && keyboard.visible
        ? Math.max(0, keyboard.height - bottomInset + keyboardVerticalOffset)
        : 0;
    return <View {...props} style={[style, { paddingBottom }]} />;
  }
  return (
    <KeyboardAvoidingView
      {...props}
      behavior={enabled ? behavior : undefined}
      contentContainerStyle={contentContainerStyle}
      enabled={enabled}
      keyboardVerticalOffset={keyboardVerticalOffset}
      style={style}
    />
  );
}
