import { Dimensions, Platform, ScrollView, StyleSheet } from 'react-native';
import type { ReactNode } from 'react';
import { spacing } from '@/theme';

export function BotGroupQuickReactionViewport({ children, shortcutCount, shortcutWidth }: {
  children: ReactNode;
  shortcutCount: number;
  shortcutWidth: number;
}) {
  const screen = Platform.OS === 'android' ? Dimensions.get('screen') : null;
  if (!screen || Math.min(screen.width, screen.height) < 600) return <>{children}</>;
  const contentWidth = shortcutCount * shortcutWidth + Math.max(0, shortcutCount - 1) * spacing.xs;
  // Only the shortcuts scroll. The More button is a sibling and never clips with them.
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={[styles.viewport, { width: contentWidth }]}
      contentContainerStyle={styles.content}
      testID="botGroup.messageMenu.reactionViewport"
    >
      {children}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  viewport: { flexGrow: 0, flexShrink: 1, minWidth: 0 },
  content: { alignItems: 'center', gap: spacing.xs },
});
