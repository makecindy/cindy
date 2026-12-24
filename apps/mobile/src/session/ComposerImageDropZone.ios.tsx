import { requireNativeView, requireOptionalNativeModule } from 'expo';
import * as FileSystem from 'expo-file-system/legacy';
import { useEffect, useState } from 'react';
import {
  Platform,
  StyleSheet,
  View,
  type NativeSyntheticEvent,
  type ViewProps,
} from 'react-native';
import { useStableCallback } from '@/hooks/useStableCallback';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { radius, spacing } from '@/theme/tokens';
import type { ComposerImageDropZoneProps } from './ComposerImageDropZone';
import {
  isComposerDroppedImageUri,
  type DroppedImageBatchEvent,
} from './droppedImageAttachment';
import { MOBILE_MAX_ATTACHMENTS } from './attachments';

export type { ComposerImageDropZoneProps } from './ComposerImageDropZone';

type DropEvent<T> = NativeSyntheticEvent<T>;

type NativeDropZoneProps = ViewProps & {
  enabled: boolean;
  maxCount: number;
  onDropActiveChange?: (event: DropEvent<{ active: boolean }>) => void;
  onDropStart?: (event: DropEvent<{ count: number }>) => void;
  onDropImages?: (event: DropEvent<DroppedImageBatchEvent>) => void;
};

const nativeComposerModule = requireOptionalNativeModule<{
  imageDropZone?: boolean;
}>('CindyComposer');

export const nativeImageDropZoneAvailable =
  Platform.OS === 'ios' && nativeComposerModule?.imageDropZone === true;

const NativeDropZone = nativeImageDropZoneAvailable
  ? requireNativeView<NativeDropZoneProps>('CindyComposer', 'ImageDropZone')
  : null;

export function ComposerImageDropZone({
  children,
  enabled,
  maxCount = MOBILE_MAX_ATTACHMENTS,
  onDropActiveChange,
  onDropStart,
  onDropCancelled,
  onDropImages,
  overlayTestID,
  style,
  testID,
}: ComposerImageDropZoneProps) {
  const styles = useThemedStyles(makeDropZoneStyles);
  const [dragOver, setDragOver] = useState(false);

  const notifyActiveChange = useStableCallback((active: boolean) => {
    setDragOver(active);
    onDropActiveChange?.(active);
  });

  const handleDropActiveChange = useStableCallback(
    ({ nativeEvent }: DropEvent<{ active: boolean }>) => {
      notifyActiveChange(enabled && Boolean(nativeEvent.active));
    },
  );

  const handleDropStart = useStableCallback(
    ({ nativeEvent }: DropEvent<{ count: number }>) => {
      if (!enabled) return;
      const count = typeof nativeEvent.count === 'number' ? nativeEvent.count : 0;
      if (count > 0) onDropStart?.(count);
    },
  );

  const handleDropImages = useStableCallback(
    ({ nativeEvent }: DropEvent<DroppedImageBatchEvent>) => {
      notifyActiveChange(false);
      const items = Array.isArray(nativeEvent.items) ? nativeEvent.items : [];
      if (!enabled) {
        for (const item of items) {
          if (item?.uri && isComposerDroppedImageUri(item.uri)) {
            void FileSystem.deleteAsync(item.uri, { idempotent: true }).catch(() => undefined);
          }
        }
        onDropCancelled?.();
        return;
      }
      onDropImages({
        items,
        totalCount: typeof nativeEvent.totalCount === 'number' ? nativeEvent.totalCount : 0,
        failedCount: typeof nativeEvent.failedCount === 'number' ? nativeEvent.failedCount : 0,
        truncatedCount: typeof nativeEvent.truncatedCount === 'number' ? nativeEvent.truncatedCount : 0,
        dedupedCount: typeof nativeEvent.dedupedCount === 'number' ? nativeEvent.dedupedCount : 0,
      });
    },
  );

  useEffect(() => {
    if (!enabled && dragOver) {
      notifyActiveChange(false);
    }
  }, [dragOver, enabled, notifyActiveChange]);

  if (!NativeDropZone) {
    return (
      <View style={style} testID={testID}>
        {children}
      </View>
    );
  }

  return (
    <NativeDropZone
      enabled={enabled}
      maxCount={Math.max(0, Math.min(MOBILE_MAX_ATTACHMENTS, maxCount))}
      onDropActiveChange={handleDropActiveChange}
      onDropStart={handleDropStart}
      onDropImages={handleDropImages}
      style={[styles.container, style]}
      testID={testID}
    >
      {children}
      {enabled && dragOver ? (
        <View
          accessible={false}
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={styles.overlay}
          testID={overlayTestID ?? (testID ? `${testID}.overlay` : 'composer.imageDropOverlay')}
        />
      ) : null}
    </NativeDropZone>
  );
}

const makeDropZoneStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      position: 'relative',
    },
    overlay: {
      backgroundColor: colors.dropOverlayBg,
      borderColor: colors.dropOverlayBorder,
      borderRadius: radius.container,
      borderStyle: 'dashed',
      borderWidth: 2,
      bottom: spacing.sm,
      left: spacing.sm,
      position: 'absolute',
      right: spacing.sm,
      top: spacing.sm,
      zIndex: 40,
    },
  });
