import { lazy } from 'react';
import { MessagesSquare } from 'lucide-react';
import { resolveSideChatDisplayTitle } from '@cindy/maker-shared/session-title';
import { registerTabKind } from '../../registry';
import { hasTabCloseInterceptor, setActiveTab } from '../../store';
import type { TabKindPlugin, TabPillRenderProps } from '../../types';
import { cancelPendingSideChat, getPendingSideChat } from './pendingSideChat';
import { requestSideChatRename, useSideChatEffectiveTitle } from './sideChatTitleStore';
import { hydrateSideChatState, type SideChatState } from './state';

const SideChatTabBody = lazy(() =>
  import('./SideChatTabBody').then((module) => ({ default: module.SideChatTabBody })),
);

function SideChatTabPillTitle({ state, t }: TabPillRenderProps<SideChatState>) {
  const effectiveTitle = useSideChatEffectiveTitle(state.sessionId, state.deviceId);
  const displayTitle = resolveSideChatDisplayTitle(effectiveTitle, t('chat.sideChat.title'));
  return <span title={displayTitle}>{displayTitle}</span>;
}

const plugin: TabKindPlugin<SideChatState> = {
  kind: 'side-chat',
  menu: {
    kind: 'side-chat',
    labelKey: 'chat.sideChat.new',
    descriptionKey: 'rightSidebar.tabs.descriptions.sideChat',
    icon: MessagesSquare,
    order: 19,
    enabled: true,
  },
  TabPillTitle: SideChatTabPillTitle,
  TabPillIcon: () => <MessagesSquare size={13} />,
  TabBody: SideChatTabBody,
  defaultState: () => ({ sessionId: null, deviceId: null }),
  hydrateState: hydrateSideChatState,
  serializeState: hydrateSideChatState,
  canRename: (state) => Boolean(state.sessionId),
  onRename: (_state, ctx) => {
    requestSideChatRename(ctx.tabId);
  },
  onBeforeClose: async (state, ctx) => {
    const pending = getPendingSideChat(ctx.tabId);
    if (pending?.status === 'creating' || (!state.sessionId && !pending?.childSession)) {
      cancelPendingSideChat(ctx.tabId);
      return true;
    }
    if (hasTabCloseInterceptor(ctx.tabId)) return true;
    await setActiveTab(ctx.sessionId, ctx.tabId);
    return false;
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
