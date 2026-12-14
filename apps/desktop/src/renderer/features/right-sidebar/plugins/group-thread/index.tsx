import { lazy } from 'react';
import { MessagesSquare } from 'lucide-react';
import {
  hydrateGroupThreadTabState,
  type GroupThreadTabState,
} from '@/features/bots/botGroupSidebarSession';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const GroupThreadTabBody = lazy(() =>
  import('./GroupThreadTabBody').then((module) => ({ default: module.GroupThreadTabBody })),
);

const groupThreadPlugin: TabKindPlugin<GroupThreadTabState> = {
  kind: 'group-thread',
  menu: {
    kind: 'group-thread',
    labelKey: 'bots.groupChat.server.topic',
    icon: MessagesSquare,
    order: 21,
    enabled: true,
    hiddenFromMenu: true,
  },
  TabPillTitle: ({ state, t }) => <>{state.title || t('bots.groupChat.server.topic')}</>,
  TabPillIcon: () => <MessagesSquare size={13} />,
  TabBody: GroupThreadTabBody,
  defaultState: () => ({ groupId: '', rootId: '' }),
  hydrateState: hydrateGroupThreadTabState,
  serializeState: hydrateGroupThreadTabState,
};

registerTabKind(groupThreadPlugin as unknown as TabKindPlugin, import.meta.hot);
