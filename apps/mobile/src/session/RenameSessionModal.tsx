import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { Modal, Platform, StyleSheet, View } from 'react-native';
import { ModalContentArea } from '@/platform/ModalContentArea';
import { useTranslation } from 'react-i18next';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton, MainWindowActionGroup } from '@/components/MobilePrimitives';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { useNativeSheetPresentation } from './nativeModalPresentation';

type RenameEditor = { id: number };

export function RenameSessionModal({
  draft,
  onCancel,
  onChangeDraft,
  onConfirm,
  onGenerate,
  generating = false,
  saving,
  visible,
  title,
  placeholder,
  saveLabel,
}: {
  draft: string;
  onCancel(): void;
  onChangeDraft(value: string): void;
  onConfirm(title?: string): void;
  onGenerate?(): void;
  generating?: boolean;
  saving: boolean;
  visible: boolean;
  title?: string;
  placeholder?: string;
  saveLabel?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const presentation = useNativeSheetPresentation({
    kind: 'sheet-modal',
    name: 'rename-session',
    visible,
    awaitDismiss: Platform.OS === 'ios',
  });
  const nextEditorId = useRef(0);
  const activeEditor = useRef<RenameEditor | null>(null);
  const [editor, setEditor] = useState<RenameEditor | null>(null);
  const latestDraft = useRef(draft);
  const latestState = useRef({ generating, saving, visible });
  useLayoutEffect(() => {
    latestDraft.current = draft;
    latestState.current = { generating, saving, visible };
  });
  useLayoutEffect(() => {
    if (!visible) {
      activeEditor.current = null;
      setEditor(current => current === null ? current : null);
      return;
    }
    if (activeEditor.current === null) {
      const next = { id: ++nextEditorId.current };
      activeEditor.current = next;
      setEditor(next);
    }
  });
  useLayoutEffect(() => () => {
    activeEditor.current = null;
  }, []);
  const changeDraft = useCallback((value: string) => {
    if (!editor || activeEditor.current !== editor) return;
    latestDraft.current = value;
    onChangeDraft(value);
  }, [editor, onChangeDraft]);
  const submit = useCallback((nativeTitle?: string) => {
    if (!editor || activeEditor.current !== editor || !latestState.current.visible) return;
    const nextTitle = (nativeTitle ?? latestDraft.current).trim();
    if (!nextTitle || latestState.current.saving || latestState.current.generating) return;
    activeEditor.current = null;
    setEditor(null);
    onConfirm(nextTitle);
  }, [editor, onConfirm]);
  const cancel = useCallback(() => {
    if (!editor || activeEditor.current !== editor) return;
    activeEditor.current = null;
    setEditor(null);
    onCancel();
  }, [editor, onCancel]);
  const generate = useCallback(() => {
    if (!editor || activeEditor.current !== editor) return;
    onGenerate?.();
  }, [editor, onGenerate]);
  const canSave = draft.trim().length > 0 && !saving && !generating;
  return (
    <Modal supportedOrientations={["portrait", "portrait-upside-down", "landscape-left", "landscape-right"]} animationType="fade" transparent visible={visible}
      onShow={presentation.markShown}
      onDismiss={Platform.OS === 'ios' ? presentation.markDismissed : undefined}
      onRequestClose={() => {
        if (!latestState.current.saving) cancel();
      }}>
      <View style={styles.backdrop} testID="home.renameSession.backdrop">
        <ModalContentArea>
        <View key={editor ? editor.id : 'closed'} style={styles.card} testID="home.renameSession.modal">
          <View style={styles.heading}>
            <Text style={styles.title}>{title ?? t('devices.list.renameSession.title')}</Text>
            {onGenerate && <MainWindowActionButton action={{
              label: t('devices.list.renameSession.aiGenerate'),
              accessibilityLabel: t('devices.list.renameSession.aiGenerate'),
              busy: generating,
              disabled: saving || generating,
              onPress: generate,
              testID: 'home.renameSession.generate',
            }} />}
          </View>
          <TextInput
            autoFocus={editor !== null}
            editable={!saving && !generating}
            maxLength={128}
            onChangeText={changeDraft}
            onSubmitEditing={({ nativeEvent }) => submit(nativeEvent.text)}
            placeholder={placeholder ?? t('devices.list.renameSession.placeholder')}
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
              onPress: cancel,
              testID: 'home.renameSession.cancel',
            }}
            primaryActions={[{
              accessibilityLabel: saving ? t('devices.list.renameSession.savingA11y') : saveLabel ?? t('devices.list.renameSession.saveA11y'),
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
