import { Pressable, StyleSheet, View } from 'react-native';
import { BookOpen, Brain } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import {
  botLearningRows,
  readBotLearningReceipts,
  type BotLearningReceipt,
} from '@cindy/maker-shared/bot-learning';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles, iconSize, iconStroke, typeScale, lineHeight, spacing } from '@/theme';
import type { ThemeColors } from '@/theme';

export interface MobileMemoryEntryRef {
  key: string;
  title: string;
  scope?: 'user' | 'project';
}

interface MobileFooterEntry {
  rowKey: string;
  item: BotLearningReceipt;
  opensMakerMemory: boolean;
}

function buildMobileEntries(
  receipts: unknown,
  isCompanion: boolean,
): MobileFooterEntry[] {
  const raw = readBotLearningReceipts(receipts);
  if (!raw.length) return [];
  if (!isCompanion) {
    return raw
      .filter((item) => item.kind === 'memory')
      .map((item) => ({
        rowKey: `memory:${item.scope ?? ''}:${item.key}`,
        item,
        opensMakerMemory: true,
      }));
  }
  const userMemories = raw.filter((item) => item.kind === 'memory' && item.scope === 'user');
  const companionOnly = raw.filter((item) => !(item.kind === 'memory' && item.scope === 'user'));
  const companionRows = botLearningRows(companionOnly);
  return [
    ...companionRows
      .filter((item) => item.kind === 'memory')
      .map((item) => ({
        rowKey: `companion:${item.kind}:${item.key}`,
        item,
        opensMakerMemory: false,
      })),
    ...userMemories.map((item) => ({
      rowKey: `user-memory:${item.key}`,
      item,
      opensMakerMemory: true,
    })),
    ...companionRows
      .filter((item) => item.kind === 'skill')
      .map((item) => ({
        rowKey: `companion:${item.kind}:${item.key}`,
        item,
        opensMakerMemory: false,
      })),
  ];
}

export function CompanionLearningFooter({
  receipts,
  onOpenSettings,
  onOpenMemoryEntry,
}: {
  receipts: unknown;
  onOpenSettings?: (page: 'memory' | 'capabilities') => void;
  onOpenMemoryEntry?: (entry: MobileMemoryEntryRef) => void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const rows = buildMobileEntries(receipts, Boolean(onOpenSettings));
  if (!rows.length) return null;
  return (
    <View testID="message.learningFooter">
      {rows.map(({ rowKey, item, opensMakerMemory }) => {
        const Icon = item.kind === 'memory' ? Brain : BookOpen;
        const label = t(
          `message.learning.${item.kind === 'memory' ? 'memory' : item.action === 'created' ? 'skillCreated' : 'skillUpdated'}`,
          { title: item.title },
        );
        if (opensMakerMemory) {
          if (!onOpenMemoryEntry) {
            return (
              <View key={rowKey} style={styles.staticRow}>
                <Icon color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />
                <Text style={styles.staticText}>{label}</Text>
              </View>
            );
          }
          return (
            <Pressable
              key={rowKey}
              accessibilityRole="button"
              style={styles.row}
              onPress={() => onOpenMemoryEntry({ key: item.key, title: item.title, scope: item.scope })}
            >
              <Icon color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />
              <Text style={styles.text}>{label}</Text>
            </Pressable>
          );
        }
        return (
          <Pressable
            key={rowKey}
            accessibilityRole="button"
            style={styles.row}
            onPress={() => onOpenSettings?.(item.kind === 'memory' ? 'memory' : 'capabilities')}
          >
            <Icon color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.thin} />
            <Text style={styles.text}>{label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}
const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 44, maxWidth: '86%' },
    staticRow: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: spacing.xs, maxWidth: '86%' },
    staticText: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
    },
    text: {
      color: colors.textTertiary,
      flexShrink: 1,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      textDecorationLine: 'underline',
    },
  });
