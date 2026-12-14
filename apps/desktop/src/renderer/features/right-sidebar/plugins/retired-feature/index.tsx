import { lazy } from 'react';
import { Info } from 'lucide-react';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';
import type { RetiredTabState } from './RetiredFeatureTabBody';

const RetiredFeatureTabBody = lazy(() =>
  import('./RetiredFeatureTabBody').then((module) => ({ default: module.RetiredFeatureTabBody })),
);

const plugin: TabKindPlugin<RetiredTabState> = {
  kind: 'retired-feature',
  menu: {
    kind: 'retired-feature',
    labelKey: 'settings.ghosts.retirement.status',
    icon: Info,
    order: 0,
    enabled: false,
    hiddenFromMenu: true,
  },
  TabPillTitle: ({ t }) => <>{t('settings.ghosts.retirement.status')}</>,
  TabPillIcon: () => <Info size={13} />,
  TabBody: RetiredFeatureTabBody,
  defaultState: () => ({}),
  serializeState: (state) => state,
  hydrateState: (raw) => (raw && typeof raw === 'object' ? (raw as RetiredTabState) : {}),
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
