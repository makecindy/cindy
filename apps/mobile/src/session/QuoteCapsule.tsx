import type { ViewInstance } from 'react-native';
import { FileTypeIcon } from '@/components/FileTypeIcon';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MessageSquareQuote, X } from 'lucide-react-native';
import { Modal, Platform, Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { Text } from '@/components/AppText';
import { quoteSourceDisplayLabel, type ChatQuote } from '@cindy/maker-shared/chat-quotes';
import { fontWeight, iconSize, iconStroke, lineHeight, radius, spacing, typeScale, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { useNativeSheetPresentation } from './nativeModalPresentation';

const PREVIEW_MAX_WIDTH = 320;
const PREVIEW_MAX_HEIGHT = 256;

interface PreviewAnchor {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface QuoteCapsuleProps {
  quotes: readonly ChatQuote[];
  variant: 'composer' | 'bubble';
  onClear?: () => void;
  testIDPrefix?: string;
}

export function QuoteCapsule({ quotes, variant, onClear, testIDPrefix = 'quoteCapsule' }: QuoteCapsuleProps) {
  const styles = useThemedStyles(makeQuoteCapsuleStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const capsuleRef = useRef<ViewInstance>(null);
  const [previewAnchor, setPreviewAnchor] = useState<PreviewAnchor | null>(null);
  const [previewModalHosted, setPreviewModalHosted] = useState(false);

  const openPreview = useCallback(() => {
    capsuleRef.current?.measureInWindow((x, y, width, height) => {
      setPreviewModalHosted(true);
      setPreviewAnchor({ x, y, width, height });
    });
  }, []);
  const closePreview = useCallback(() => setPreviewAnchor(null), []);

  const previewVisible = quotes.length > 0 && previewAnchor !== null;
  const presentation = useNativeSheetPresentation({
    kind: 'sheet-modal',
    name: 'quote-preview',
    visible: previewVisible,
    awaitDismiss: Platform.OS === 'ios',
  });

  if (quotes.length === 0) return null;

  const cardWidth = Math.min(PREVIEW_MAX_WIDTH, screenWidth - spacing.lg * 2);
  const placeBelow = previewAnchor !== null
    && previewAnchor.y - spacing.lg < PREVIEW_MAX_HEIGHT + spacing.sm;
  const anchorStyle = previewAnchor
    ? {
      ...(placeBelow
        ? { top: Math.max(spacing.lg, previewAnchor.y + previewAnchor.height + spacing.sm) }
        : { bottom: Math.max(spacing.lg, screenHeight - previewAnchor.y + spacing.sm) }),
      ...(variant === 'bubble'
        ? {
          right: Math.min(
            Math.max(spacing.lg, screenWidth - (previewAnchor.x + previewAnchor.width)),
            screenWidth - cardWidth - spacing.lg,
          ),
        }
        : {
          left: Math.min(Math.max(spacing.lg, previewAnchor.x), screenWidth - cardWidth - spacing.lg),
        }),
    }
    : null;

  return (
    <View style={variant === 'bubble' ? styles.containerBubble : styles.containerComposer} testID={testIDPrefix}>
      <Pressable
        accessibilityLabel={t('message.quote.countPreviewHint', { n: quotes.length })}
        accessibilityRole="button"
        onPress={openPreview}
        ref={capsuleRef}
        style={({ pressed }) => [styles.capsule, pressed && styles.pressed]}
        testID={`${testIDPrefix}.pill`}
      >
        <MessageSquareQuote color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        <Text style={styles.capsuleText}>{t('message.quote.count', { n: quotes.length })}</Text>
        {variant === 'composer' && onClear ? (
          <Pressable
            accessibilityLabel={t('message.quote.remove')}
            accessibilityRole="button"
            hitSlop={8}
            onPress={onClear}
            style={({ pressed }) => [styles.clearButton, pressed && styles.pressed]}
            testID={`${testIDPrefix}.clear`}
          >
            <X color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
          </Pressable>
        ) : null}
      </Pressable>
      {previewModalHosted ? (
        <Modal
          animationType="fade"
          onDismiss={Platform.OS === 'ios' ? presentation.markDismissed : undefined}
          onRequestClose={closePreview}
          onShow={presentation.markShown}
          supportedOrientations={['portrait', 'landscape']}
          transparent
          visible={Boolean(previewAnchor && anchorStyle)}
        >
          {previewAnchor && anchorStyle ? (
            <Pressable
              accessibilityLabel={t('message.quote.closePreview')}
              onPress={closePreview}
              style={styles.previewBackdrop}
              testID={`${testIDPrefix}.previewBackdrop`}
            >
              <View
                style={[styles.previewCard, { maxWidth: cardWidth }, anchorStyle]}
                testID={`${testIDPrefix}.preview`}
              >
                <ScrollView bounces={false} style={styles.previewScroll}>
                  {quotes.map((quote, index) => (
                    <View key={index} style={[styles.previewItem, index > 0 && styles.previewItemGap]}>
                      <Text numberOfLines={3} style={styles.previewText}>
                        {`“${quote.text}”`}
                      </Text>
                      {quote.sourcePath ? (
                        <View style={styles.previewSourceRow}>
                          <FileTypeIcon name={quote.sourcePath} color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                          <Text numberOfLines={1} style={styles.previewSourceText}>
                            {quoteSourceDisplayLabel(quote)}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  ))}
                </ScrollView>
              </View>
            </Pressable>
          ) : null}
        </Modal>
      ) : null}
    </View>
  );
}

function makeQuoteCapsuleStyles(colors: ThemeColors) {
  return {
    containerComposer: {
      alignItems: 'flex-start' as const,
      paddingBottom: spacing.sm,
    },
    containerBubble: {
      alignItems: 'flex-end' as const,
      marginBottom: spacing.xs,
    },
    capsule: {
      alignItems: 'center' as const,
      backgroundColor: colors.surfaceChip,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: 1,
      flexDirection: 'row' as const,
      gap: spacing.xs,
      paddingHorizontal: spacing.md,
      paddingVertical: 6,
    },
    capsuleText: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.medium,
    },
    clearButton: {
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
      marginLeft: spacing.xs,
    },
    previewBackdrop: {
      flex: 1,
    },
    previewCard: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: 1,
      maxHeight: PREVIEW_MAX_HEIGHT,
      position: 'absolute' as const,
    },
    previewScroll: {
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    previewItem: {
      gap: 2,
      paddingBottom: spacing.xs,
    },
    previewItemGap: {
      borderTopColor: colors.border,
      borderTopWidth: 1,
      marginTop: spacing.sm,
      paddingTop: spacing.sm,
    },
    previewText: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    previewSourceRow: {
      alignItems: 'center' as const,
      flexDirection: 'row' as const,
      gap: 4,
    },
    previewSourceText: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
    pressed: {
      opacity: 0.7,
    },
  };
}
