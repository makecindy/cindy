import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { Brain, ChevronDown, ChevronRight } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { readMemoryReadReceipts } from '@cindy/maker-shared/memory-reads';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, iconSize, iconStroke, typeScale, lineHeight, spacing } from '@/theme';
import type { ThemeColors } from '@/theme';

/**
 * Quiet collapsible receipt under a reply whose turn called `memory_read`.
 * Memory entries live on the computer that ran the task and have no detail page on the phone,
 * so tapping only expands/collapses the plain-text list of read memory titles.
 */
export function MemoryReadsFooter({ reads }: { reads: unknown }) {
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
            return (
              <View key={`${item.scope ?? 'other'}:${item.key}`} style={styles.itemRow}>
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
    itemText: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    scopeText: {
      color: colors.textTertiary,
      opacity: 0.8,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
    },
  });
