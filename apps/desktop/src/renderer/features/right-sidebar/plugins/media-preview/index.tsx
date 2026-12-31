import { Box, ImageIcon, ImagePlay, Music, Video } from 'lucide-react';
import { lazy } from 'react';
import { parseSidebarMediaPreview, type SidebarMediaPreview } from '../../../../../shared/sidebarMediaPreview';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const MediaPreviewTabBody = lazy(() =>
  import('./MediaPreviewTabBody').then((module) => ({ default: module.MediaPreviewTabBody })),
);

const icons = { image: ImageIcon, video: Video, audio: Music, model: Box };

const plugin: TabKindPlugin<SidebarMediaPreview | null> = {
  kind: 'media-preview',
  menu: {
    kind: 'media-preview',
    labelKey: 'attachmentPreview.open',
    icon: ImagePlay,
    order: 20,
    enabled: true,
    hiddenFromMenu: true,
  },
  TabPillTitle: ({ state, t }) => <>{state?.name || t('attachmentPreview.open')}</>,
  TabPillIcon: ({ state }) => {
    const Icon = icons[state?.kind ?? 'image'];
    return <Icon size={13} />;
  },
  TabBody: MediaPreviewTabBody,
  defaultState: () => null,
  hydrateState: parseSidebarMediaPreview,
};

registerTabKind(plugin as TabKindPlugin, import.meta.hot);
