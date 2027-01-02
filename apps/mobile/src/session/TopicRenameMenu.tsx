import { useRef, useState, type ReactNode } from 'react';
import { Alert } from 'react-native';
import { Pencil, Pin, PinOff } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { MountOnFirstOpen } from './MountOnFirstOpen';
import { RenameSessionModal } from './RenameSessionModal';
import { RowActionContextMenu } from './RowActionContextMenu';
import { sessionMenuAllowsRename } from './sessionMenu';
import { useTopicPinWriter } from './topicPin';
import { renameTopic } from './topicRename';
import type { RemoteSession } from './types';

export function TopicRenameMenu({ deviceId, session, writable, pinned, testID, children }: {
  deviceId: string;
  session: RemoteSession | null;
  writable: boolean;
  pinned?: boolean;
  testID?: string;
  children: (bind: { title: string | undefined; onLongPress?: () => void }) => ReactNode;
}) {
  const { t } = useTranslation();
  const { invoke } = useDeviceLinkActions();
  const setPinned = useTopicPinWriter(deviceId);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<RemoteSession | null>(null);
  const [saving, setSaving] = useState<{ title: string } | null>(null);
  const latestSave = useRef<{ title: string } | null>(null);
  const title = saving?.title ?? session?.title?.trim();
  const canEdit = writable && session !== null
    && sessionMenuAllowsRename({ ...session, deviceLinkDeviceId: deviceId }, false);
  const confirm = (value?: string) => {
    const target = editing;
    const next = (value ?? draft).trim();
    setEditing(null);
    if (!target || !next || next === target.title.trim()) return;
    if (!canEdit) {
      Alert.alert(t('devices.list.alert.renameFailed'));
      return;
    }
    const owner = getMobileAuthOwner();
    const save = { title: next };
    latestSave.current = save;
    setSaving(save);
    void renameTopic(invoke, deviceId, target, next).catch((error: unknown) => {
      if (isMobileAuthOwnerCurrent(owner)) {
        Alert.alert(t('devices.list.alert.renameFailed'), humanizeRemoteError(error));
      }
    }).finally(() => {
      if (latestSave.current === save) setSaving(null);
    });
  };
  return <>
    <RowActionContextMenu testID={testID} actions={[...(pinned === undefined ? [] : [{
      id: pinned ? 'unpin' : 'pin',
      label: t(pinned ? 'session.menu.unpin' : 'session.menu.pin'),
      image: pinned ? 'pin.slash' as const : 'pin' as const,
      icon: pinned ? PinOff : Pin,
      disabled: !canEdit,
      onPress: () => { if (session && canEdit) setPinned(session.id, !pinned); },
    }]), {
      id: 'rename',
      label: t('groupChat.thread.renameTopic'),
      image: 'pencil',
      icon: Pencil,
      disabled: !canEdit,
      onPress: () => {
        if (!session || !canEdit) return;
        const target = { ...session, title: title ?? '' };
        setDraft(target.title);
        setEditing(target);
      },
    }]}>
      {({ onLongPress }) => children({ title, onLongPress })}
    </RowActionContextMenu>
    <MountOnFirstOpen open={editing !== null}>{() => <RenameSessionModal
      title={t('groupChat.thread.renameTopicTitle')}
      placeholder={t('groupChat.thread.renameTopicPlaceholder')}
      saveLabel={t('devices.common.save')}
      draft={draft}
      onChangeDraft={setDraft}
      onCancel={() => setEditing(null)}
      onConfirm={confirm}
      saving={false}
      visible={editing !== null}
    />}</MountOnFirstOpen>
  </>;
}
