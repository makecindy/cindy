import { Globe, Volume2 } from 'lucide-react';
import type { TFunction } from 'i18next';
import { lazy, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { normalizePersistableFavicon } from '../../../../../shared/faviconPersistence';
import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const BrowserTabBody = lazy(() =>
  import('./BrowserTabBody').then((module) => ({ default: module.BrowserTabBody })),
);

export interface WebBrowserPluginPreviewIdentity {
  instanceId: string;
  dataOwnerId: string;
  slot?: string;
  pauseOrigin?: string;
}

export interface WebBrowserState {
  url: string;
  title: string;
  favicon: string | null;
  isAudible: boolean;
  nativePopupSurfaceId?: string;
  pluginPreview?: WebBrowserPluginPreviewIdentity;
}

const DEFAULT_STATE: WebBrowserState = {
  url: 'about:blank',
  title: '',
  favicon: null,
  isAudible: false,
};

function WebBrowserTabPillTitle({
  state,
  t,
}: {
  state: WebBrowserState;
  t: TFunction;
}) {
  if (state.title) return <>{state.title}</>;
  return <>{t('rightSidebar.browser.newTab')}</>;
}

export function WebBrowserTabPillIcon({ state }: { state: WebBrowserState }) {
  const { t } = useTranslation();
  const base = state.favicon ? (
    <FaviconImage
      key={state.favicon}
      src={state.favicon}
    />
  ) : (
    <Globe size={13} />
  );
  if (!state.isAudible) return base;
  return (
    <span className={cn('relative inline-flex')}>
      {base}
      <Volume2
        size={9}
        strokeWidth={2.5}
        className="pointer-events-none absolute -bottom-0.5 -right-1 text-[var(--accent-cta-bg)]"
        aria-label={t('rightSidebar.browser.audible')}
      />
    </span>
  );
}

function FaviconImage({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <Globe size={13} />;
  return (
    <img
      src={src}
      alt=""
      width={13}
      height={13}
      draggable={false}
      onError={() => setFailed(true)}
      style={{ objectFit: 'contain' }}
    />
  );
}

const plugin: TabKindPlugin<WebBrowserState> = {
  kind: 'web-browser',
  menu: {
    kind: 'web-browser',
    labelKey: 'rightSidebar.tabs.kinds.browser',
    descriptionKey: 'rightSidebar.tabs.descriptions.browser',
    icon: Globe,
    order: 20,
    enabled: true,
  },
  TabPillTitle: WebBrowserTabPillTitle,
  TabPillIcon: WebBrowserTabPillIcon,
  TabBody: BrowserTabBody,
  defaultState: () => ({ ...DEFAULT_STATE }),
  hydrateState: (raw): WebBrowserState => {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_STATE };
    const obj = raw as Record<string, unknown>;
    const url = typeof obj.url === 'string' ? obj.url : DEFAULT_STATE.url;
    const title = typeof obj.title === 'string' ? obj.title : DEFAULT_STATE.title;
    const favicon =
      typeof obj.favicon === 'string'
        ? normalizePersistableFavicon(obj.favicon)
        : obj.favicon === null
        ? null
        : DEFAULT_STATE.favicon;
    const rawPreview = obj.pluginPreview;
    let pluginPreview: WebBrowserPluginPreviewIdentity | undefined;
    if (rawPreview && typeof rawPreview === 'object' && !Array.isArray(rawPreview)) {
      const p = rawPreview as Record<string, unknown>;
      if (typeof p.instanceId === 'string' && typeof p.dataOwnerId === 'string') {
        pluginPreview = {
          instanceId: p.instanceId,
          dataOwnerId: p.dataOwnerId,
          ...(typeof p.slot === 'string' && p.slot ? { slot: p.slot } : {}),
          ...(typeof p.pauseOrigin === 'string' && p.pauseOrigin ? { pauseOrigin: p.pauseOrigin } : {}),
        };
      }
    }
    return { url, title, favicon, isAudible: obj.isAudible === true, ...(pluginPreview ? { pluginPreview } : {}) };
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);
