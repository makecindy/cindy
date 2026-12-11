import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Eye, RefreshCw } from 'lucide-react-native';
import type { HiddenChatGroup } from '@cindy/maker-shared/chatConversationList';
import { useChatClient } from '@/chat/useChatServer';
import { Text } from '@/components/AppText';
import { useTheme, useThemedStyles } from '@/theme';
import { iconSize, iconStroke } from '@/theme/tokens';
import { HomeReadingRow } from './HomeReadingRow';
import { homeListStyles } from './HomeListVisuals';
import { HomeSectionOptionsSheet, type HomeSectionOptionItem } from './HomeSectionOptionsSheet';

export function HiddenChatGroups({ refresh }: { refresh(): Promise<void> }) {
  const api = useChatClient();
  return api.enabled ? <HiddenChatGroupsPanel key={api.owner} api={api} refresh={refresh} /> : null;
}

function HiddenChatGroupsPanel({ api, refresh }: { api: ReturnType<typeof useChatClient>; refresh(): Promise<void> }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(homeListStyles);
  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState<HiddenChatGroup[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pending = useRef(false);
  const title = t('groupChat.hiddenGroups.title');

  const load = async () => {
    const rows = await api.client.listHiddenGroups();
    if (api.current()) setGroups(rows);
  };
  const run = async (group?: HiddenChatGroup) => {
    if (pending.current || !api.current()) return;
    pending.current = true;
    setBusy(true);
    setError(undefined);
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
      if (api.current()) setBusy(false);
    }
  };
  const items: HomeSectionOptionItem[] = groups.map(group => ({
    id: group.id,
    title: group.name,
    subtitle: t('groupChat.hiddenGroups.restore'),
    icon: Eye,
    disabled: busy,
    onPress: () => void run(group),
  }));
  if (busy || (!groups.length && !error)) items.push({
    id: 'status',
    title: t(busy ? 'groupChat.hiddenGroups.loading' : 'groupChat.hiddenGroups.empty'),
    disabled: true,
    onPress: () => {},
  });
  if (error) items.push({
    id: 'retry',
    title: t('devices.resources.retry'),
    subtitle: t(error),
    icon: RefreshCw,
    disabled: busy,
    onPress: () => void run(),
  });

  return (
    <>
      <HomeReadingRow accessibilityRole="button" accessibilityLabel={title} testID="home.hiddenChatGroups"
        rowStyle={styles.projectRow} disabled={busy} onPress={() => {
          setGroups([]);
          setOpen(true);
          void run();
        }}>
        <Eye color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        <Text style={styles.projectTitle}>{title}</Text>
      </HomeReadingRow>
      {open && <HomeSectionOptionsSheet visible title={title} testID="home.hiddenChatGroupsSheet"
        sections={[{ id: 'groups', items }]} onClose={() => setOpen(false)} />}
    </>
  );
}
