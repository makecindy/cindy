import { createContext, useContext } from 'react';
import { StyleSheet, View } from 'react-native';

export const ChatMediaTintColor = createContext<string | undefined>(undefined);

export function ChatMediaTint() {
  const backgroundColor = useContext(ChatMediaTintColor);
  return backgroundColor ? <View pointerEvents="none" accessible={false}
    style={[StyleSheet.absoluteFill, { backgroundColor, opacity: 0.06 }]} /> : null;
}
