import { lazy } from 'react';
import { MessagesSquare } from 'lucide-react';
import {
  hydrateDmThreadTabState,
  type DmThreadTabState,
} from '@/features/bots/botGroupSidebarSession';
import { namedTopicTitle, useDmTopicTitle } from '@/features/bots/dmTopicTitle';
import { supersedeDmThreadOpenFor } from '../../lib/dmThreadOpenIntent';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin, TabPillRenderProps } from '../../types';

const DmThreadTabBody = lazy(() =>
  import('./DmThreadTabBody').then((module) => ({ default: module.DmThreadTabBody })),
);

function DmThreadTabPillTitle({ state, t }: TabPillRenderProps<DmThreadTabState>) {
  const title = namedTopicTitle(useDmTopicTitle(state.threadSessionId, state.deviceId));
  return <>{title || state.title || t('bots.groupChat.server.topic')}</>;
}

const dmThreadPlugin: TabKindPlugin<DmThreadTabState> = {
  kind: 'dm-thread',
  menu: {
    kind: 'dm-thread',
    labelKey: 'bots.groupChat.server.topic',
    icon: MessagesSquare,
    order: 22,
    enabled: true,
    hiddenFromMenu: true,
  },
  TabPillTitle: DmThreadTabPillTitle,
  TabPillIcon: () => <MessagesSquare size={13} />,
  TabBody: DmThreadTabBody,
  defaultState: () => ({ botId: '', rootSessionId: '', rootClientId: '' }),
  hydrateState: hydrateDmThreadTabState,
  serializeState: hydrateDmThreadTabState,
  onBeforeClose: (state) => supersedeDmThreadOpenFor(state.threadSessionId),
};

registerTabKind(dmThreadPlugin as unknown as TabKindPlugin, import.meta.hot);
