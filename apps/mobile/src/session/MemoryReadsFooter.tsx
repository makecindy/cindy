import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { readMemoryReadReceipts, type MemoryReadReceipt } from '@cindy/maker-shared/memory-reads';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, iconSize, iconStroke, typeScale, lineHeight, spacing } from '@/theme';
import type { ThemeColors } from '@/theme';

export function MemoryReadsFooter({
  reads,
  onOpenMemoryEntry,
  companion = false,
  onOpenCompanionMemory,
}: {
  reads: unknown;
  onOpenMemoryEntry?: (entry: MemoryReadReceipt) => void;
  companion?: boolean;
  onOpenCompanionMemory?: () => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [expanded, setExpanded] = useState(false);
  const items = readMemoryReadReceipts(reads);
  if (!items.length) return null;

  const Chevron = expanded ? ChevronDown : ChevronRight;
  const scopeLabel = (scope?: 'user' | 'project') =>
    scope === 'user'
      ? t('message.learning.memoryScopeUser')
      : scope === 'project'
        ? t('message.learning.memoryScopeProject')
        : null;

  return (
    <View testID="message.memoryReadsFooter">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={styles.toggleRow}
        onPress={() => setExpanded((value) => !value)}
      >
        <Brain color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />
        <Text style={styles.toggleText}>
          {t('message.learning.memoryReads', { count: items.length })}
        </Text>
        <Chevron color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />
      </Pressable>
      {expanded ? (
        <View testID="message.memoryReadsList" style={styles.list}>
          {items.map((item) => {
            const scopeText = scopeLabel(item.scope);
            const rowKey = `${item.scope ?? 'other'}:${item.key}`;
            const openEntry = item.scope && onOpenMemoryEntry;
            const onPress = companion && item.scope === 'project'
              ? onOpenCompanionMemory
              : openEntry ? () => openEntry(item) : undefined;
            if (onPress) {
              return (
                <Pressable
                  key={rowKey}
                  accessibilityRole="button"
                  style={styles.itemButton}
                  onPress={onPress}
                >
                  <Text style={styles.itemLink} numberOfLines={1}>
                    {item.title}
                  </Text>
                  {scopeText ? <Text style={styles.scopeText}>{scopeText}</Text> : null}
                </Pressable>
              );
            }
            return (
              <View key={rowKey} style={styles.itemRow}>
                <Text style={styles.itemText} numberOfLines={1}>
                  {item.title}
                </Text>
                {scopeText ? <Text style={styles.scopeText}>{scopeText}</Text> : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    toggleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      minHeight: 44,
      maxWidth: '86%',
    },
    toggleText: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    list: {
      paddingLeft: spacing.lg,
      paddingBottom: spacing.xs,
      gap: spacing.xs,
      maxWidth: '86%',
    },
    itemRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    itemButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      minHeight: 36,
    },
    itemText: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    itemLink: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      textDecorationLine: 'underline',
    },
    scopeText: {
      color: colors.textTertiary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
  });
