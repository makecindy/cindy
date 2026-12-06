/**
 * bot-glance plugin —— 右侧栏伙伴「近况」单例页签。
 *
 * 不出现在「+」菜单里（避免污染普通非伙伴任务），由伙伴头部近况按钮、
 * 左侧栏伙伴二级任务、以及伙伴对话内委派任务卡片按需打开。
 */
import { lazy } from 'react';
import { LayoutGrid } from 'lucide-react';
import type { TFunction } from 'i18next';

import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';
import { hydrateBotGlanceTabState, type BotGlanceTabState } from '../../lib/openBotGlanceTab';

const BotGlanceTabBody = lazy(() =>
  import('./BotGlanceTabBody').then((module) => ({ default: module.BotGlanceTabBody })),
);

function BotGlanceTabPillTitle({ state, t }: { state: BotGlanceTabState; t: TFunction }) {
  const hydrated = hydrateBotGlanceTabState(state);
  return <>{hydrated.botName || t('bots.glance.tabTitle')}</>;
}

const plugin: TabKindPlugin<BotGlanceTabState> = {
  kind: 'bot-glance',
  menu: {
    kind: 'bot-glance',
    labelKey: 'bots.glance.tabTitle',
    icon: LayoutGrid,
    order: 17,
    enabled: true,
    hiddenFromMenu: true,
    singleton: true,
  },
  TabPillTitle: BotGlanceTabPillTitle,
  TabBody: BotGlanceTabBody,
  defaultState: () => ({ botId: '' }),
  hydrateState: hydrateBotGlanceTabState,
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
