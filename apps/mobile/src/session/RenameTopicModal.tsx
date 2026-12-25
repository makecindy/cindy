import { useEffect, useState } from 'react';
import { Modal, Platform, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { BOT_GROUP_TOPIC_TITLE_MAX_CHARS, limitBotGroupTopicTitleInput, normalizeBotGroupTopicTitle } from '@cindy/maker-shared/botGroupChat';
import { ModalContentArea } from '@/platform/ModalContentArea';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionGroup } from '@/components/MobilePrimitives';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { useNativeSheetPresentation } from './nativeModalPresentation';

export function RenameTopicModal({
  initialTitle,
  onCancel,
  onConfirm,
  saving,
  visible,
}: {
  initialTitle?: string | null;
  onCancel(): void;
  onConfirm(title: string): void;
  saving: boolean;
  visible: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initialTitle ?? '');
  const [touched, setTouched] = useState(false);

  useEffect(() => {
    if (!visible) return;
    setDraft(initialTitle ?? '');
    setTouched(false);
  }, [initialTitle, visible]);

  const presentation = useNativeSheetPresentation({
    kind: 'sheet-modal',
    name: 'rename-topic',
    visible,
    awaitDismiss: Platform.OS === 'ios',
  });

  const normalized = normalizeBotGroupTopicTitle(draft);
  const initialNormalized = normalizeBotGroupTopicTitle(initialTitle);
  const charCount = Array.from(draft).length;
  const emptyError = touched && !normalized;
  const canSave = Boolean(normalized) && normalized !== initialNormalized && !saving;

  const submit = () => {
    if (saving) return;
    if (!normalized) {
      setTouched(true);
      return;
    }
    if (normalized === initialNormalized) {
      onCancel();
      return;
    }
    onConfirm(normalized);
  };

  return (
    <Modal
      supportedOrientations={['portrait', 'portrait-upside-down', 'landscape-left', 'landscape-right']}
      animationType="fade"
      transparent
      visible={visible}
      onShow={presentation.markShown}
      onDismiss={Platform.OS === 'ios' ? presentation.markDismissed : undefined}
      onRequestClose={() => {
        if (!saving) onCancel();
      }}
    >
      <View style={styles.backdrop} testID="botGroup.renameTopic.backdrop">
        <ModalContentArea>
          <View style={styles.card} testID="botGroup.renameTopic.modal">
            <View style={styles.heading}>
              <Text style={styles.title}>{t('groupChat.thread.renameTopicTitle')}</Text>
              <Text style={styles.hint}>{t('groupChat.thread.renameTopicHint')}</Text>
            </View>
            <View style={styles.field}>
              <TextInput
                autoFocus
                editable={!saving}
                onChangeText={(value) => {
                  setDraft(limitBotGroupTopicTitleInput(value));
                  if (!touched) setTouched(true);
                }}
                onSubmitEditing={submit}
                placeholder={t('groupChat.thread.renameTopicPlaceholder')}
                placeholderTextColor={colors.textPlaceholder}
                returnKeyType="done"
                selectTextOnFocus
                style={styles.input}
                testID="botGroup.renameTopic.input"
                value={draft}
              />
              <View style={styles.metaRow}>
                <Text style={styles.errorText} testID="botGroup.renameTopic.error">
                  {emptyError ? t('groupChat.thread.renameTopicEmpty') : ''}
                </Text>
                <Text style={styles.counter}>
                  {charCount}/{BOT_GROUP_TOPIC_TITLE_MAX_CHARS}
                </Text>
              </View>
            </View>
            <MainWindowActionGroup
              cancelAction={{
                accessibilityLabel: t('devices.common.cancel'),
                disabled: saving,
                label: t('devices.common.cancel'),
                onPress: onCancel,
                testID: 'botGroup.renameTopic.cancel',
              }}
              primaryActions={[{
                accessibilityLabel: t('devices.common.save'),
                busy: saving,
                disabled: !canSave,
                label: t('devices.common.save'),
                onPress: submit,
                testID: 'botGroup.renameTopic.save',
                tone: 'primary',
              }]}
              testID="botGroup.renameTopic.actions"
            />
          </View>
        </ModalContentArea>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  backdrop: {
    alignItems: 'center',
    backgroundColor: colors.overlay,
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
  },
  card: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.md,
    maxWidth: 360,
    padding: spacing.lg,
    width: '100%',
  },
  heading: {
    gap: spacing.xs,
  },
  title: {
    color: colors.textPrimary,
    fontSize: typeScale.title,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.title,
  },
  hint: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  field: {
    gap: spacing.xs,
  },
  input: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    color: colors.textPrimary,
    fontSize: typeScale.body,
    minHeight: 48,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  metaRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.sm,
    minHeight: lineHeight.caption,
    paddingHorizontal: spacing.xs,
  },
  errorText: {
    color: colors.destructive,
    flex: 1,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
  },
  counter: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    fontVariant: ['tabular-nums'],
    lineHeight: lineHeight.caption,
  },
});
