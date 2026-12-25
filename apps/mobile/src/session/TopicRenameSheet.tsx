import { useEffect, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { BOT_GROUP_TOPIC_TITLE_MAX_CHARS, normalizeBotGroupTopicTitle } from '@cindy/maker-shared/botGroupChat';
import { useTranslation } from 'react-i18next';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useThemedStyles, type ThemeColors } from '@/theme';
import { lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { CompanionSheet } from './CompanionSheet';

const key = (name: string) => `groupChat.thread.${name}`;

export function TopicRenameSheet({ visible, title, saving, onClose, onSubmit }: {
  visible: boolean;
  title: string;
  saving: boolean;
  onClose(): void;
  onSubmit(title: string): void;
}) {
  const { t } = useTranslation(), styles = useThemedStyles(makeStyles);
  const [draft, setDraft] = useState(title);
  useEffect(() => { if (visible) setDraft(title); }, [visible, title]);
  const normalized = normalizeBotGroupTopicTitle(draft);
  const changed = normalized !== null && normalized !== normalizeBotGroupTopicTitle(title);
  return <CompanionSheet visible={visible} title={t(key('renameTopic'))} onClose={onClose} testID="botGroup.topicRename.sheet" initialSnap="half"
    footer={<MainWindowActionButton action={{ label: t(key('renameTopicConfirm')), disabled: saving || !changed, onPress: () => { if (changed) onSubmit(normalized); } }} />}>
    <View style={styles.content}>
      <TextInput style={styles.input} value={draft} maxLength={BOT_GROUP_TOPIC_TITLE_MAX_CHARS} editable={!saving} autoFocus
        accessibilityLabel={t(key('topicTitleLabel'))} placeholder={t(key('renameTopicPlaceholder'))} placeholderTextColor={styles.placeholder.color}
        onChangeText={setDraft} onSubmitEditing={() => { if (changed && !saving) onSubmit(normalized); }} returnKeyType="done" testID="botGroup.topicRename.input" />
      <Text style={styles.hint}>{t(key('renameTopicHint'))}</Text>
    </View>
  </CompanionSheet>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { padding: spacing.lg, gap: spacing.sm },
  input: { minHeight: 44, borderRadius: radius.container, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, paddingHorizontal: spacing.lg,
    color: colors.textPrimary, backgroundColor: colors.surfaceElevated, fontSize: typeScale.body },
  placeholder: { color: colors.textPlaceholder },
  hint: { fontSize: typeScale.caption, lineHeight: lineHeight.caption, color: colors.textSecondary },
});
