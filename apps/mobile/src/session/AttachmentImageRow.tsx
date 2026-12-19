import type { ReactNode } from 'react';
import Animated from 'react-native-reanimated';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { motionDuration, radius, useTheme } from '@/theme';
import type { AttachmentTileLayout } from './mediaThumbnail';
import { Platform, ScrollView, StyleSheet } from 'react-native';
import { USER_IMAGE_TILE_GAP } from '@cindy/maker-shared/user-image-strip';

export function AttachmentImageRow({
  align,
  tileHeight,
  children,
  testID = 'message.attachmentImageRow',
}: {
  align: 'left' | 'right';
  tileHeight: number;
  children: ReactNode;
  testID?: string;
}) {
  return (
    <ScrollView
      horizontal
      nestedScrollEnabled
      keyboardShouldPersistTaps={Platform.OS === 'android' ? 'handled' : undefined}
      directionalLockEnabled
      alwaysBounceHorizontal={false}
      showsHorizontalScrollIndicator={false}
      style={[styles.row, align === 'right' ? styles.rowRight : styles.rowLeft, { height: tileHeight }]}
      contentContainerStyle={[styles.content, { gap: USER_IMAGE_TILE_GAP, height: tileHeight }]}
      testID={testID}
    >
      {children}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { flexGrow: 0, flexShrink: 0, maxWidth: '100%' },
  rowLeft: { alignSelf: 'flex-start' },
  rowRight: { alignSelf: 'flex-end' },
  content: { alignItems: 'flex-start', flexDirection: 'row' },
});

export function AttachmentImageFrame({ tile, children }: { tile?: AttachmentTileLayout; children: ReactNode }) {
  const reduceMotion = useReduceMotionEnabled();
  const { colors } = useTheme();
  if (!tile) return <>{children}</>;
  return (
    <Animated.View style={[tile.frame, {
      alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
      borderRadius: radius.container, backgroundColor: colors.surfaceChip,
      transitionProperty: 'width', transitionDuration: reduceMotion === false ? motionDuration.fast : 0,
    }]}>
      {children}
    </Animated.View>
  );
}
