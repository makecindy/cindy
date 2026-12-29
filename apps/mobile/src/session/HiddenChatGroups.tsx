import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, RefreshCw } from 'lucide-react-native';
import type { HiddenChatGroup } from '@cindy/maker-shared/chatConversationList';
import { useChatClient } from '@/chat/useChatServer';
import { HomeSectionOptionsSheet, type HomeSectionOptionItem } from './HomeSectionOptionsSheet';
import { MountOnFirstOpen } from './MountOnFirstOpen';

export function HiddenChatGroupsSheet({ visible, onClose, refresh }: {
  visible: boolean;
  onClose(): void;
  refresh(): Promise<void>;
}) {
  const api = useChatClient();
  const open = visible && api.enabled;
  return (
    <MountOnFirstOpen key={api.owner} open={open}>
      {() => <HiddenChatGroupsSheetBody api={api} visible={open} onClose={onClose} refresh={refresh} />}
    </MountOnFirstOpen>
  );
}

function HiddenChatGroupsSheetBody({ api, visible, onClose, refresh }: {
  api: ReturnType<typeof useChatClient>;
  visible: boolean;
  onClose(): void;
  refresh(): Promise<void>;
}) {
  const { t } = useTranslation();
  const [groups, setGroups] = useState<HiddenChatGroup[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const reloadOnIdle = useRef(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const title = t('groupChat.hiddenGroups.title');

  const load = async () => {
    const rows = await api.client.listHiddenGroups();
    if (api.current()) setGroups(rows);
  };
  const run = async (group?: HiddenChatGroup) => {
    if (!api.current()) return;
    if (pending.current) {
      if (!group) reloadOnIdle.current = true;
      return;
    }
    pending.current = true;
    setBusy(true);
    setError(undefined);
    if (!group) setGroups([]);
    try {
      if (!group) await load();
      else {
        const operationId = Date.now() + '-' + Math.random().toString(36).slice(2);
        await api.client.restoreHiddenGroup(group.id, group.revision, operationId);
        if (!api.current()) return;
        setGroups(rows => rows.filter(row => row.id !== group.id));
        void refresh().catch(() => undefined);
      }
    } catch (failure) {
      if (!api.current()) return;
      setError(failure instanceof Error && failure.message === 'REVISION_CONFLICT'
        ? 'groupChat.hiddenGroups.conflict' : 'groupChat.server.loadFailed');
      if (group) {
        setGroups([]);
        await load().catch(() => undefined);
      }
    } finally {
      pending.current = false;
      if (api.current()) {
        if (reloadOnIdle.current && visibleRef.current) {
          reloadOnIdle.current = false;
          void run();
        } else {
          reloadOnIdle.current = false;
          setBusy(false);
        }
      }
    }
  };
  const runRef = useRef(run);
  runRef.current = run;
  useEffect(() => {
    if (visible) void runRef.current();
  }, [visible]);

  const items: HomeSectionOptionItem[] = groups.map(group => ({
    id: group.id,
    title: group.name,
    subtitle: t('groupChat.hiddenGroups.restore'),
    sfSymbol: 'eye',
    icon: Eye,
    disabled: busy,
    onPress: () => void run(group),
  }));
  if (!groups.length && (busy || !error)) items.push({
    id: 'status',
    title: t(busy ? 'groupChat.hiddenGroups.loading' : 'groupChat.hiddenGroups.empty'),
    disabled: true,
    onPress: () => {},
  });
  if (error) items.push({
    id: 'retry',
    title: t('devices.resources.retry'),
    subtitle: t(error),
    sfSymbol: 'arrow.clockwise',
    icon: RefreshCw,
    disabled: busy,
    onPress: () => void run(),
  });

  return (
    <HomeSectionOptionsSheet
      visible={visible}
      title={title}
      testID="home.hiddenChatGroupsSheet"
      sections={[{ id: 'groups', items }]}
      onClose={onClose}
    />
  );
}
