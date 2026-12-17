import { createRef, useLayoutEffect, useMemo, useState } from 'react';
import { Modal, StyleSheet, View } from 'react-native';
import { ModalContentArea } from '@/platform/ModalContentArea';
import { useTranslation } from 'react-i18next';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton, MainWindowActionGroup } from '@/components/MobilePrimitives';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';

export function RenameSessionModal({
  draft,
  onCancel,
  onChangeDraft,
  onConfirm,
  onGenerate,
  generating = false,
  saving,
  visible,
}: {
  draft: string;
  onCancel(): void;
  onChangeDraft(value: string): void;
  onConfirm(): void;
  onGenerate?(): void;
  generating?: boolean;
  saving: boolean;
  visible: boolean;
}) {
  const input = useMemo(() => createRef<string>(), [visible]);
  const [requestedTitle, setRequestedTitle] = useState<string | null>(null);
  useLayoutEffect(() => {
    input.current = visible && !saving && !generating ? draft : null;
    return () => { input.current = null; };
  }, [draft, generating, input, saving, visible]);

  useLayoutEffect(() => {
    if (requestedTitle === null) return;
    setRequestedTitle(null);
    if (requestedTitle === draft && input.current === draft) onConfirm();
  }, [draft, input, onConfirm, requestedTitle]);

  const changeDraft = (value: string) => {
    if (input.current === null) return;
    input.current = value;
    onChangeDraft(value);
  };
  const submit = (text?: string) => {
    if (input.current === null) return;
    if (text !== undefined && text !== input.current) changeDraft(text);
    if (input.current.trim()) setRequestedTitle(input.current);
  };

  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const canSave = draft.trim().length > 0 && !saving && !generating;
  return (
    <Modal supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]} animationType="fade" transparent visible={visible}
      onRequestClose={() => {
        if (!saving) onCancel();
      }}>
      <View style={styles.backdrop} testID="home.renameSession.backdrop">
        <ModalContentArea>
        <View style={styles.card} testID="home.renameSession.modal">
          <View style={styles.heading}>
            <Text style={styles.title}>{t('devices.list.renameSession.title')}</Text>
            {onGenerate && <MainWindowActionButton action={{
              label: t('devices.list.renameSession.aiGenerate'),
              accessibilityLabel: t('devices.list.renameSession.aiGenerate'),
              busy: generating,
              disabled: saving || generating,
              onPress: onGenerate,
              testID: 'home.renameSession.generate',
            }} />}
          </View>
          <TextInput
            autoFocus
            editable={!saving && !generating}
            maxLength={128}
            onChangeText={changeDraft}
            onSubmitEditing={event => submit(event?.nativeEvent.text)}
            placeholder={t('devices.list.renameSession.placeholder')}
            placeholderTextColor={colors.textPlaceholder}
            returnKeyType="done"
            selectTextOnFocus
            style={styles.input}
            testID="home.renameSession.input"
            value={draft}
          />
          <MainWindowActionGroup
            cancelAction={{
              accessibilityLabel: t('devices.list.a11y.cancelRename'),
              disabled: saving,
              label: t('devices.common.cancel'),
              onPress: onCancel,
              testID: 'home.renameSession.cancel',
            }}
            primaryActions={[{
              accessibilityLabel: saving ? t('devices.list.renameSession.savingA11y') : t('devices.list.renameSession.saveA11y'),
              busy: saving,
              disabled: !canSave,
              label: t('devices.common.save'),
              onPress: () => submit(),
              testID: 'home.renameSession.save',
              tone: 'primary',
            }]}
            testID="home.renameSession.actions"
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
  heading: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between', gap: spacing.sm },
  title: {
    flexShrink: 1,
    color: colors.textPrimary,
    fontSize: typeScale.title,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.title,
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
});
