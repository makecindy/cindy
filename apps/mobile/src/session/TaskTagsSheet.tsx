import { useEffect, useRef, useState } from 'react';
import { Platform, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme, radius, spacing } from '@/theme';
import { useAuth } from '@/auth/AuthContext';
import { TaskTagsPanel } from './TaskTags';
import { ComposerSheet } from './ComposerSheet';
import { NativeTaskTagsExpanded } from './TaskTagsNative';
import { taskTagsPageTitle, useTaskTagsNativePage } from './taskTagsNativePage';
import { SheetModal } from './SheetModal';
import { remoteSessionStore } from './remoteSessionStore';
import type { RemoteSession } from './types';

export function useTaskTagsSheet(visible: boolean, onClosed?: () => void) {
  const [phase, setPhase] = useState<'idle' | 'opening' | 'open' | 'closing'>('idle');
  useEffect(() => {
    if (!visible) setPhase('idle');
  }, [visible]);
  return {
    parentVisible: visible && phase === 'idle',
    mounted: phase === 'open' || phase === 'closing',
    visible: visible && phase === 'open',
    open: () => setPhase('opening'),
    close: () => setPhase('closing'),
    parentClosed: () => {
      if (visible && phase === 'opening') setPhase('open');
      else onClosed?.();
    },
    closed: () => setPhase('idle'),
  };
}

type TaskTagsSheetProps = {
  session: RemoteSession;
  deviceId?: string;
  disabled?: boolean;
  visible: boolean;
  onClose(): void;
  onClosed(): void;
};

export function TaskTagsSheet(props: TaskTagsSheetProps) {
  return Platform.OS === 'ios' ? <IosTaskTagsSheet {...props} /> : <AndroidTaskTagsSheet {...props} />;
}

function IosTaskTagsSheet({ session, deviceId, disabled, visible, onClose, onClosed }: TaskTagsSheetProps) {
  const { t } = useTranslation();
  const tagPage = useTaskTagsNativePage();
  const panel = (
    <TaskTagsPanel
      key={`${deviceId ?? session.canonicalDeviceId ?? session.deviceLinkDeviceId}:${session.id}`}
      session={session}
      deviceId={deviceId}
      disabled={disabled}
      expanded
      showDone={false}
      onExpandedChange={() => {}}
      renderExpanded={(state) => (
        <NativeTaskTagsExpanded state={state} onSortingChange={tagPage.onSortingChange} />
      )}
      onPageChange={tagPage.onPageChange}
    />
  );
  const page = tagPage.page ?? 'list';
  return (
    <ComposerSheet
      visible={visible}
      title={taskTagsPageTitle(page, t)}
      onBack={page === 'list' ? onClose : tagPage.back}
      backDisabled={page === 'list' ? false : tagPage.backDisabled}
      backLabel={t('taskTags.back')}
      onClose={onClose}
      onClosed={onClosed}
      nativeContent
      nativeEditMode={tagPage.sorting}
      testID="taskTags.sheet"
    >
      {panel}
    </ComposerSheet>
  );
}

function AndroidTaskTagsSheet({ session, deviceId, disabled, visible, onClose, onClosed }: TaskTagsSheetProps) {
  const { user, accountGeneration } = useAuth();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const [presentation, setPresentation] = useState({ visible, active: visible, opening: 0 });
  if (presentation.visible !== visible) {
    setPresentation({ visible, active: visible || presentation.active, opening: presentation.opening + (visible ? 1 : 0) });
  }
  const target = deviceId ?? session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? remoteSessionStore.getSessionDeviceId(session.id);
  const surfaceKey = JSON.stringify([user?.id, accountGeneration, target, session.id, presentation.opening]);
  const liveSurface = useRef({ surfaceKey, visible });
  liveSurface.current = { surfaceKey, visible };
  if (!visible && !presentation.active) return null;

  const requestClose = () => {
    if (liveSurface.current.surfaceKey === surfaceKey && liveSurface.current.visible) onClose();
  };
  const finishClose = () => {
    if (liveSurface.current.surfaceKey !== surfaceKey || liveSurface.current.visible) return;
    setPresentation(current => ({ ...current, active: false }));
    onClosed();
  };
  return (
    <TaskTagsPanel
      key={surfaceKey}
      session={session}
      deviceId={deviceId}
      disabled={disabled}
      expanded
      showDone={false}
      onExpandedChange={() => {}}
      renderSurface={(content) => (
        <SheetModal
          nativePresentation
          visible={visible}
          onRequestClose={requestClose}
          onBackdropPress={requestClose}
          onClosed={finishClose}
          keyboardAvoiding
        >
          <View
            style={{
              backgroundColor: colors.surface,
              borderTopLeftRadius: radius.container,
              borderTopRightRadius: radius.container,
              padding: spacing.lg,
              paddingBottom: spacing.lg + insets.bottom,
              maxHeight: '90%',
            }}
          >
            {content}
          </View>
        </SheetModal>
      )}
    />
  );
}
