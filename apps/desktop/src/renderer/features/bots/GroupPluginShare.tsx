import { createContext, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronRight, Puzzle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { groupPluginCaption, resolveGroupPluginLinks, type BotGroupPluginCard, type GroupPluginLinkResult, groupPluginPreviews, groupPluginSummary, groupPluginSummaryReference, organizationPluginDenied, marketPluginPreviews, type GroupPluginPresentation, type GroupPluginScope, type GroupPluginPreview } from '@cindy/maker-shared/botGroupChat';
import { groupPluginPresentation, groupPluginUrls } from '../../../../../../packages/maker-shared/src/botGroupPluginPreview';
import { extractIpcError } from '@/utils/ipcError';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { SearchInput } from '@/components/ui/search-input';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { getDataOwnerAuthMode } from '@/lib/authService';
import { peekPublicMarketItem, peekPublicMarketShare, pluginCatalogOwnerKey } from '../plugin/lib/pluginCatalogMemory';
import { marketDetailCacheFor } from '../plugin/lib/marketDetailCache';
import { usePluginMarketIcon } from '../plugin/lib/usePluginMarketIcon';
import type { PluginMarketItem } from '../../../shared/pluginMarket';

export function groupPluginMarket() {
  return window.electronAPI.sidebarTabWindow?.groupPluginShare ?? window.electronAPI.pluginMarket;
}

const readPreview = groupPluginPreviews(async url => ({ plugin: await groupPluginMarket().publicSharePreview(url) }), getDataOwnerGeneration);
const marketPreviews = { public: marketPluginPreviews(), organization: marketPluginPreviews() };

export function useGroupPluginSummary(text: string) {
  const { t } = useTranslation();
  const ref = groupPluginSummaryReference(text);
  const preview = useGroupPluginPreview(ref ?? '', !!ref);
  return groupPluginSummary(text, t('settings.tabs.ghosts'), preview?.links[0]);
}

function useMarketOwner(enabled: boolean) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const mode = enabled ? getDataOwnerAuthMode(owner) : undefined;
  const { i18n } = useTranslation();
  const key = mode ? pluginCatalogOwnerKey(mode, owner.dataOwnerId, owner.generation, i18n.resolvedLanguage ?? i18n.language) : undefined;
  return { owner, key };
}

export function useGroupPluginPreview(body: string, enabled: boolean, card?: BotGroupPluginCard, active = true) {
  const caption = enabled ? groupPluginCaption(body, card) : '';
  const base = window.electronAPI?.clientEndpoints?.shareBaseUrl ?? '';
  const { owner, key } = useMarketOwner(caption.includes('/s/'));
  const initial = useMemo(() => groupPluginUrls(caption, base).map(url => ({
    url, plugin: key ? peekPublicMarketShare(key, url) : undefined,
  })), [caption, owner, key, base]);
  const [result, setResult] = useState<GroupPluginLinkResult>();
  const links = result?.initial === initial ? result.links : initial;
  const displayed = useEffectEvent(() => links);
  useEffect(() => {
    if (!active || !initial.length) return;
    let cancel: (() => void) | undefined;
    const refresh = () => {
      cancel?.();
      if (!isDataOwnerGenerationCurrent(owner)) return;
      const at = Date.now();
      cancel = resolveGroupPluginLinks(displayed(), url => key ? peekPublicMarketShare(key, url) : undefined,
        readPreview, (plugin, url) => {
          if (key && isDataOwnerGenerationCurrent(owner)) marketDetailCacheFor(key).rememberPreview(plugin, at, url);
        }, next => { if (isDataOwnerGenerationCurrent(owner)) setResult({ initial, links: next }); });
    };
    refresh();
    window.addEventListener('online', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      cancel?.();
      window.removeEventListener('online', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [initial, active, owner, key]);
  return enabled ? groupPluginPresentation(body, card, links) : null;
}

export async function readOrganizationPlugin(id: string) {
  const topic = window.electronAPI.sidebarTabWindow?.groupPluginShare;
  if (topic) {
    const item = (await topic.groupPreviews([id])).find(plugin => plugin.pluginId === id);
    if (!item) throw Error('NOT_FOUND');
    return item;
  }
  const item = await window.electronAPI.pluginMarket.detail(id);
  if (item.scope !== 'organization' || item.sourceType !== 'server' || item.pluginId !== id) throw Error('NOT_FOUND');
  return item;
}

export const GroupPluginTopicTab = createContext<string | null>(null);

function useOpenGroupPlugin() {
  const navigate = useNavigate();
  const tabId = useContext(GroupPluginTopicTab);
  const { t } = useTranslation();
  return (pluginId: string) => {
    if (!tabId) {
      void navigate('/plugins?market=' + encodeURIComponent(pluginId));
      return;
    }
    const result = window.electronAPI.sidebarTabWindow?.navigateGroupTopic?.(tabId, { type: 'plugin', pluginId });
    void Promise.resolve(result).catch(() => false).then(sent => {
      if (!sent) toast.error(t('settings.ghosts.market.errors.generic'));
    });
  };
}

const marketCards = new Set<{ id: string; scope: GroupPluginScope; refresh: () => void; deny: () => void }>();

function refreshMarketCards() {
  for (const card of marketCards) card.refresh();
}

function hideOrganizationPlugin(id: string) {
  for (const card of marketCards) if (card.scope === 'organization' && card.id === id) card.deny();
}

function MarketPluginCard({ id, scope }: { id: string; scope: GroupPluginScope }) {
  const { t } = useTranslation();
  const open = useOpenGroupPlugin();
  const { owner, key } = useMarketOwner(scope === 'public');
  const cached = key ? peekPublicMarketItem(key, id) : undefined;
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  const [result, setResult] = useState<{
    owner: typeof owner; key?: string; market?: ReturnType<typeof peekPublicMarketItem>; item?: GroupPluginPreview | null;
  }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => setVisible(entries.some(entry => entry.isIntersecting)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let revision = 0;
    const refresh = () => {
      if (!visible || !isDataOwnerGenerationCurrent(owner)) return;
      const request = ++revision;
      const current = key ? peekPublicMarketItem(key, id) : undefined;
      if (current) {
        setResult({ owner, key, market: current });
        return;
      }
      const at = Date.now();
      void marketPreviews[scope](owner, id, ids => groupPluginMarket().groupPreviews(ids, scope)
        .catch(error => { throw extractIpcError(error) ?? error; })).then(item => {
        if (request !== revision || !isDataOwnerGenerationCurrent(owner)) return;
        if (item && key) marketDetailCacheFor(key).rememberPreview(item, at);
        if (item === null && scope === 'organization') hideOrganizationPlugin(id);
        else setResult({ owner, key, item });
      });
    };
    const card = { id, scope, refresh, deny: () => {
      revision++;
      setResult({ owner, item: null });
    } };
    if (!marketCards.size) window.addEventListener('focus', refreshMarketCards);
    marketCards.add(card);
    refresh();
    return () => {
      revision++;
      marketCards.delete(card);
      if (!marketCards.size) window.removeEventListener('focus', refreshMarketCards);
    };
  }, [id, scope, owner, visible, retry, key, !!cached]);
  const current = result?.owner === owner && result.key === key ? result : undefined;
  const market = cached ?? current?.market;
  const item = current?.item;
  return <div ref={ref} className="flex max-w-full flex-col">{market ? 'sourceType' in market
    ? <CachedMarketCard item={market} /> : <PluginCard plugin={market} /> : !current
    ? <PluginPlaceholder />
    : item === undefined ? <button type="button" className="my-1 flex items-center gap-2 rounded-lg border border-[var(--border-default)] px-3 py-2 text-13 text-[var(--text-secondary)]"
      onClick={() => { setResult(undefined); setRetry(value => value + 1); }}>
      {t(scope === 'public' ? 'settings.tabs.ghosts' : 'bots.groupChat.composer.organizationPlugins')}<span>{t('bots.retry')}</span>
    </button>
    : !item ? <span className="my-1 flex items-center gap-2 rounded-lg border border-[var(--border-default)] px-3 py-2 text-13 text-[var(--text-secondary)]">
    <Puzzle size={16} aria-hidden />{t(scope === 'public' ? 'settings.ghosts.market.errors.notFound' : 'bots.groupChat.composer.organizationPluginDenied')}
  </span> : scope === 'public' ? <PluginCard plugin={item} /> : <PluginCard plugin={item} onOpen={async () => {
    try {
      await readOrganizationPlugin(id);
      if (isDataOwnerGenerationCurrent(owner)) open(id);
    } catch (error) {
      if (!isDataOwnerGenerationCurrent(owner)) return;
      if (organizationPluginDenied(extractIpcError(error) ?? error)) hideOrganizationPlugin(id);
      else toast.error(t('settings.ghosts.market.errors.generic'));
    }
  }} />}</div>;
}

function CachedMarketCard({ item }: { item: PluginMarketItem }) {
  const { iconDataUrl } = usePluginMarketIcon(item, { deferUntilVisible: false });
  return <PluginCard plugin={{ pluginId: item.pluginId, name: item.name, description: item.description, icon: iconDataUrl }} />;
}

const pluginTitleClass = 'text-14 leading-[1.4286]';
const pluginDescriptionClass = 'mt-1 h-[2lh] text-12 leading-[1.3333]';

function PluginPlaceholder() {
  return <span aria-busy className="my-1 flex w-72 max-w-full flex-col rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
    <span className="flex gap-3 p-3">
      <span className="size-11 shrink-0 rounded-xl bg-[var(--surface-chip)]" />
      <span className="min-w-0 flex-1">
        <span className={`flex h-[1lh] items-center ${pluginTitleClass}`}>
          <span className="h-3 w-1/2 rounded bg-[var(--surface-chip)]" />
        </span>
        <span className={`flex flex-col justify-around ${pluginDescriptionClass}`}>
          <span className="h-2.5 rounded bg-[var(--surface-chip)]" />
          <span className="h-2.5 w-3/4 rounded bg-[var(--surface-chip)]" />
        </span>
      </span>
    </span>
    <span className="flex h-9 items-center justify-between border-t border-[var(--border-default)] px-3">
      <span className="h-2.5 w-1/3 rounded bg-[var(--surface-chip)]" />
      <span className="h-2.5 w-1/4 rounded bg-[var(--surface-chip)]" />
    </span>
  </span>;
}

export function GroupPluginCard({ market, links }: GroupPluginPresentation) {
  return <>
    {market && <MarketPluginCard key={market.scope + market.pluginId} id={market.pluginId} scope={market.scope} />}
    {links.map(({ url, plugin }) => plugin ? <PluginCard key={url} plugin={plugin} /> : <PluginPlaceholder key={url} />)}
  </>;
}

function PluginCard({ plugin, onOpen }: {
  plugin: GroupPluginPreview;
  onOpen?: () => void;
}) {
  const { t } = useTranslation();
  const open = useOpenGroupPlugin();
  return (
    <button type="button" className="my-1 flex w-72 max-w-full flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] text-left text-[var(--text-primary)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      onClick={event => { event.stopPropagation(); if (onOpen) onOpen(); else open(plugin.marketId ?? plugin.pluginId); }}>
      <span className="flex w-full items-start gap-3 p-3">
        <span className="flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[var(--surface-chip)]">
          {plugin.icon ? <img src={plugin.icon} alt="" className="size-full object-contain" /> : <Puzzle size={22} aria-hidden />}
        </span>
        <span className="min-w-0">
          <span className={`block truncate font-medium ${pluginTitleClass}`}>{plugin.name}</span>
          <span className={`line-clamp-2 break-words text-[var(--text-secondary)] ${pluginDescriptionClass}`}>{plugin.description}</span>
        </span>
      </span>
      <span className="flex min-h-9 w-full items-center gap-1 border-t border-[var(--border-default)] px-3 text-12 text-[var(--text-secondary)]">
        Cindy · {t(onOpen ? 'bots.groupChat.composer.organizationPlugins' : 'settings.tabs.ghosts')}
        <span className="ml-auto text-[var(--text-primary)]">{t('bots.groupChat.composer.pluginDetails')}</span><ChevronRight size={14} aria-hidden />
      </span>
    </button>
  );
}

function MarketIcon({ item }: { item: PluginMarketItem }) {
  const icon = usePluginMarketIcon(item, { deferUntilVisible: false });
  return <span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-[var(--surface-chip)]">
    {icon.iconDataUrl ? <img className="size-full object-contain" alt="" src={icon.iconDataUrl} onLoad={icon.onIconLoad}
      onError={() => icon.onIconLoadError()} /> : <Puzzle size={18} aria-hidden />}
  </span>;
}

export function GroupPluginPicker({ onClose, onPick }: { onClose(): void; onPick(item: PluginMarketItem): void }) {
  const { t } = useTranslation();
  const [scope, setScope] = useState<'public' | 'organization'>('public');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<PluginMarketItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [request, setRequest] = useState<{ cursor: string | null }>({ cursor: null });
  const [state, setState] = useState<'busy' | 'ready' | 'error'>('busy');
  useEffect(() => {
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const page = await groupPluginMarket().query({ scope, query: query.trim(), limit: 20, cursor: request.cursor });
        if (!current) return;
        if (scope === 'organization' && page.organizationAccessError) { setState('error'); return; }
        const matches = page.items.filter(item => item.scope === scope && item.sourceType === 'server');
        setItems(old => request.cursor ? [...old, ...matches] : matches);
        setNext(page.nextCursor);
        setState(page.unavailableReason && !matches.length ? 'error' : 'ready');
      } catch { if (current) setState('error'); }
    }, query && !request.cursor ? 200 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [scope, query, request]);
  const search = (value: string) => {
    setQuery(value); setItems([]); setNext(null); setState('busy'); setRequest({ cursor: null });
  };
  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
      <Dialog.Content aria-describedby={undefined} onPointerDownOutside={event => event.preventDefault()} className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[75vh] w-[min(440px,calc(100vw-32px))] flex-col gap-3 p-4 outline-none">
        <div className="flex items-center justify-between">
          <Dialog.Title className="text-16 font-medium">{t('bots.groupChat.composer.sendPlugin')}</Dialog.Title>
          <Dialog.Close className="rounded-full p-1 hover:bg-[var(--surface-hover)]" aria-label={t('commonUi.confirmDialog.cancel')}><X size={16} /></Dialog.Close>
        </div>
        <div className="flex gap-1 rounded-lg bg-[var(--surface-chip)] p-1">
          {(['public', 'organization'] as const).map(value => <button type="button" key={value} aria-pressed={scope === value}
            className="flex-1 rounded py-1 text-13 text-[var(--text-secondary)] aria-pressed:bg-[var(--surface-elevated)] aria-pressed:text-[var(--text-primary)]"
            onClick={() => { if (scope !== value) { setScope(value); search(''); } }}>
            {t(value === 'organization' ? 'bots.groupChat.composer.organizationPlugins' : 'bots.groupChat.composer.publicPlugins')}
          </button>)}
        </div>
        <SearchInput value={query} autoFocus placeholder={t(scope === 'organization' ? 'bots.groupChat.composer.searchOrganizationPlugins' : 'bots.groupChat.composer.searchPlugins')} onChange={search} onClear={() => search('')} />
        <div className="min-h-16 overflow-y-auto">
          {items.map(item => <button type="button" key={item.pluginId} className="flex w-full items-center gap-3 rounded-lg p-2 text-left hover:bg-[var(--surface-hover)] focus-visible:bg-[var(--surface-hover)]" onClick={() => onPick(item)}>
            <MarketIcon item={item} />
            <span className="min-w-0"><span className="block truncate text-14 font-medium">{item.name}</span>
              <span className="block truncate text-12 text-[var(--text-secondary)]">{item.description || item.author}</span></span>
          </button>)}
          {state === 'busy' ? <div className="flex justify-center p-3"><Spinner size={16} /></div>
            : state === 'error' || next ? <button type="button" className="w-full p-3 text-13" onClick={() => {
              setState('busy'); setRequest({ cursor: state === 'error' ? request.cursor : next });
            }}>{t(state === 'error' ? 'commonUi.retry' : 'bots.groupChat.composer.morePlugins')}</button>
              : !items.length && <p className="p-3 text-center text-13 text-[var(--text-secondary)]">{t('bots.groupChat.composer.noPlugins')}</p>}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
