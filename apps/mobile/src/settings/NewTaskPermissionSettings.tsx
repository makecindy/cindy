import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { NativePullDownMenu, usesNativePullDownMenu } from '@/platform/chrome';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import { MobileChoicePickerList } from '@/session/MobileChoicePickerList';
import {
  NEW_TASK_DEFAULT_PERMISSIONS,
  normalizeNewTaskDefaultPermission,
  type NewTaskDefaultPermission,
} from '@/session/newSession';
import { readNewSessionPreferences, saveNewTaskDefaultPermission } from '@/session/newSessionPreferenceStore';
import { permissionPresentation } from '@/session/permissionPresentation';
import { ChoicePickerRow, SettingsGroup } from '@/session/SettingsGroupRows';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';

const FOLLOW_LAST = 'followLast';

export function NewTaskPermissionSettings() {
  const { t } = useTranslation();
  const owner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner, getMobileAuthOwner);
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [mode, setMode] = useState<NewTaskDefaultPermission | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [snap, setSnap] = useState<ContextSheetSnap>('half');
  const revision = useRef(0);

  const reload = async () => {
    const started = ++revision.current;
    const stored = normalizeNewTaskDefaultPermission((await readNewSessionPreferences()).defaultPermissionMode);
    if (started !== revision.current) return;
    setMode(stored);
    setReady(true);
  };

  useEffect(() => {
    setReady(false);
    setFailed(false);
    setOpen(false);
    void reload();
    return () => { revision.current += 1; };
  }, [owner]);

  const select = async (id: string) => {
    setOpen(false);
    if (!ready) return;
    const next = normalizeNewTaskDefaultPermission(id);
    const started = ++revision.current;
    setFailed(false);
    setMode(next);
    try {
      await saveNewTaskDefaultPermission(next);
    } catch {
      if (started !== revision.current) return;
      setFailed(true);
      await reload();
    }
  };

  const title = t('settings.newTaskPermission.title');
  const activeId = mode ?? FOLLOW_LAST;
  const options = [
    { id: FOLLOW_LAST, label: t('settings.newTaskPermission.followLast'), description: '' },
    ...NEW_TASK_DEFAULT_PERMISSIONS.map((id) => {
      const { label, description } = permissionPresentation(id);
      return { id, label, description };
    }),
  ];
  const openPicker = () => {
    if (!ready || usesNativePullDownMenu()) return;
    setSnap('half');
    setOpen(true);
  };

  return (
    <>
      <SettingsGroup
        footer={t('settings.newTaskPermission.footer')}
        messages={[failed && { text: t('settings.newTaskPermission.saveFailed') }]}
        testID="settings.newTaskPermission"
      >
        <NativePullDownMenu
          actions={options.map(({ id, label, description }) => ({
            id,
            state: id === activeId ? 'on' : 'off',
            title: label,
            ...(description ? { subtitle: description } : {}),
          }))}
          disabled={!ready}
          onAction={(id) => { void select(id); }}
        >
          <ChoicePickerRow
            expanded={open}
            label={title}
            onPress={openPicker}
            testID="settings.newTaskPermission.picker"
            value={ready ? options.find(({ id }) => id === activeId)?.label ?? '' : ''}
          />
        </NativePullDownMenu>
      </SettingsGroup>
      <SheetModal
        backdropTestID="settings.newTaskPermission.backdrop"
        nativePresentation
        onBackdropPress={() => setOpen(false)}
        onRequestClose={() => setOpen(false)}
        visible={open}
      >
        <SheetSurface
          bottomInset={insets.bottom}
          heights={computeContextSheetSnapHeights({ safeAreaTopInset: insets.top, screenHeight: height })}
          onClose={() => setOpen(false)}
          onSnapChange={setSnap}
          snap={snap}
          testID="settings.newTaskPermission.sheet"
          title={title}
        >
          <MobileChoicePickerList
            activeId={activeId}
            onSelect={(id) => { void select(id); }}
            options={options}
            testID="settings.newTaskPermission.option"
          />
        </SheetSurface>
      </SheetModal>
    </>
  );
}
