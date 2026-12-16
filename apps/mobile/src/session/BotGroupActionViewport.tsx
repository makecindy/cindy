import type { ReactNode } from 'react';
import { Dimensions, Platform, ScrollView, StyleSheet } from 'react-native';

export function isAndroidTabletMenu() {
  const screen = Platform.OS === 'android' ? Dimensions.get('screen') : null;
  return !!screen && Math.min(screen.width, screen.height) >= 600;
}

export function BotGroupActionViewport({ children }: { children: ReactNode }) {
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      style={styles.viewport}
      testID="botGroup.messageMenu.actions"
    >
      {children}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  viewport: { flexGrow: 0, flexShrink: 1, minHeight: 0 },
});
