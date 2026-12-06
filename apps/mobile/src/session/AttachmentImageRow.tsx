/**
 * 用户消息附图的一行等高磁贴（对标 Desktop UserImageStrip / xdanger/cindy#186）。
 *
 * 行高只看张数（1 张 176 / 2 张 132 / 3 张及以上 104pt，见
 * `@cindy/maker-shared/user-image-strip`），图片加载前、加载中、加载后都不变，
 * 所以图片到达时不会把下方气泡顶跳。永不换行：放不下时横向滑动，纵向手势照常
 * 交给消息列表。正式消息（MessageRenderer 的 AttachmentStrip）与待发送气泡
 * （PendingSendBubble）共用这一行，发送前后同一张图同一位置、同一尺寸。
 */
import type { ReactNode } from 'react';
import Animated from 'react-native-reanimated';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { motionDuration, radius, useTheme } from '@/theme';
import type { AttachmentTileLayout } from './mediaThumbnail';
import { ScrollView, StyleSheet } from 'react-native';
import { USER_IMAGE_TILE_GAP } from '@cindy/maker-shared/user-image-strip';

export function AttachmentImageRow({
  align,
  tileHeight,
  children,
  testID = 'message.attachmentImageRow',
}: {
  /** `right` under the user's own bubble; `left` for letters and other senders. */
  align: 'left' | 'right';
  /** The shared tile height of this message (`userImageTileHeight(count)`). */
  tileHeight: number;
  children: ReactNode;
  testID?: string;
}) {
  return (
    <ScrollView
      horizontal
      nestedScrollEnabled
      directionalLockEnabled
      // A row that fits must not rubber-band or show a bar; one that overflows slides sideways.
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

/** Keep the original mounted decoder while the tile width settles. */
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
