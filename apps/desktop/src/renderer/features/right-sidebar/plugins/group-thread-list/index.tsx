import { lazy } from 'react';
import { MessagesSquare } from 'lucide-react';
import {
  hydrateGroupThreadListTabState,
  type GroupThreadListTabState,
} from '@/features/bots/botGroupSidebarSession';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const GroupThreadListTabBody = lazy(() =>
  import('../group-thread/GroupThreadTabBody').then((module) => ({
    default: module.GroupThreadListTabBody,
  })),
);

const groupThreadListPlugin: TabKindPlugin<GroupThreadListTabState> = {
  kind: 'group-thread-list',
  menu: {
    kind: 'group-thread-list',
    labelKey: 'bots.groupChat.server.thread.indexTitle',
    icon: MessagesSquare,
    order: 10,
    enabled: true,
    singleton: true,
  },
  TabPillTitle: ({ t }) => <>{t('bots.groupChat.server.thread.indexTitle')}</>,
  TabPillIcon: () => <MessagesSquare size={13} />,
  TabBody: GroupThreadListTabBody,
  defaultState: () => ({ groupId: '', filter: 'mine' }),
  hydrateState: hydrateGroupThreadListTabState,
  serializeState: hydrateGroupThreadListTabState,
};

registerTabKind(groupThreadListPlugin as unknown as TabKindPlugin, import.meta.hot);
