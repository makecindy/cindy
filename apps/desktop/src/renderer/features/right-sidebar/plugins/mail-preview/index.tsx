import { lazy } from 'react';
import { Mail } from 'lucide-react';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';
import type { MailPreviewState } from './MailPreviewTabBody';

const MailPreviewTabBody = lazy(() =>
  import('./MailPreviewTabBody').then((module) => ({ default: module.MailPreviewTabBody })),
);

const plugin: TabKindPlugin<MailPreviewState> = {
  kind: 'mail-preview',
  menu: {
    kind: 'mail-preview',
    labelKey: 'mailReader.title',
    icon: Mail,
    order: 20,
    enabled: true,
    hiddenFromMenu: true,
    singleton: true,
  },
  TabPillTitle: ({ t }) => <>{t('mailReader.title')}</>,
  TabPillIcon: () => <Mail size={13} />,
  TabBody: MailPreviewTabBody,
  defaultState: () => ({ url: '' }),
  hydrateState: (raw) => ({
    url: typeof (raw as MailPreviewState)?.url === 'string' ? (raw as MailPreviewState).url : '',
    ...(typeof (raw as MailPreviewState)?.callId === 'string' &&
    (raw as MailPreviewState).callId!.length <= 128
      ? { callId: (raw as MailPreviewState).callId }
      : {}),
  }),
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
