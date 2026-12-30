import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronRight, Puzzle, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { groupPluginLink, groupPluginPreviews, groupPluginSummary, groupPluginSummaryReference, organizationPluginDenied, organizationPluginPreviews, type GroupPluginPreview } from '@cindy/maker-shared/botGroupChat';
import { extractIpcError } from '@/utils/ipcError';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { SearchInput } from '@/components/ui/search-input';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import { usePluginMarketIcon } from '../plugin/lib/usePluginMarketIcon';
import type { PluginMarketItem } from '../../../shared/pluginMarket';

export function groupPluginMarket() {
  return window.electronAPI.sidebarTabWindow?.groupPluginShare ?? window.electronAPI.pluginMarket;
}

const readPreview = groupPluginPreviews(async url => groupPluginMarket().publicSharePreview(url));
const readOrganizationPreview = organizationPluginPreviews();

export function useGroupPluginSummary(text: string) {
  const { t } = useTranslation();
  const ref = groupPluginSummaryReference(text);
  const preview = useGroupPluginPreview(ref ?? '', !!ref);
  return groupPluginSummary(text, t('settings.tabs.ghosts'), preview?.plugin ? preview.url : undefined);
}

export function useGroupPluginPreview(body: string, enabled: boolean) {
  const link = enabled ? groupPluginLink(body) : null;
  const url = link?.organizationPluginId ? undefined : link?.url;
  const [result, setResult] = useState<{ url: string; plugin: GroupPluginPreview }>();
  useEffect(() => {
    if (!url) return;
    let live = true;
    void readPreview(url).then(plugin => { if (live) setResult(plugin ? { url, plugin } : undefined); });
    return () => { live = false; };
  }, [url]);
  if (link?.organizationPluginId) return { ...link, plugin: null };
  return link && result && result.url === url ? { ...link, plugin: result.plugin } : null;
}

export async function readOrganizationPlugin(id: string) {
  const topic = window.electronAPI.sidebarTabWindow?.groupPluginShare;
  if (topic) {
    const item = (await topic.organizationPreviews([id])).find(plugin => plugin.pluginId === id);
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

const organizationCards = new Set<{ id: string; refresh: () => void; deny: () => void }>();

function refreshOrganizationCards() {
  for (const card of organizationCards) card.refresh();
}

function hideOrganizationPlugin(id: string) {
  for (const card of organizationCards) if (card.id === id) card.deny();
}

function OrganizationPluginCard({ id }: { id: string }) {
  const { t } = useTranslation();
  const open = useOpenGroupPlugin();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  const [result, setResult] = useState<{ owner: typeof owner; item: GroupPluginPreview | null | undefined }>();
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
      void readOrganizationPreview(owner, id, ids => groupPluginMarket().organizationPreviews(ids)
        .catch(error => { throw extractIpcError(error) ?? error; })).then(item => {
        if (request !== revision || !isDataOwnerGenerationCurrent(owner)) return;
        if (item === null) hideOrganizationPlugin(id);
        else setResult({ owner, item });
      });
    };
    const card = { id, refresh, deny: () => {
      revision++;
      setResult({ owner, item: null });
    } };
    if (!organizationCards.size) window.addEventListener('focus', refreshOrganizationCards);
    organizationCards.add(card);
    refresh();
    return () => {
      revision++;
      organizationCards.delete(card);
      if (!organizationCards.size) window.removeEventListener('focus', refreshOrganizationCards);
    };
  }, [id, owner, visible, retry]);
  const item = result?.owner === owner ? result.item : undefined;
  return <div ref={ref} className="flex max-w-full flex-col">{result?.owner !== owner
    ? <span aria-busy className="my-1 h-28 w-72 max-w-full rounded-xl bg-[var(--surface-chip)]" />
    : item === undefined ? <button type="button" className="my-1 flex items-center gap-2 rounded-lg border border-[var(--border-default)] px-3 py-2 text-13 text-[var(--text-secondary)]"
      onClick={() => { setResult(undefined); setRetry(value => value + 1); }}>
      {t('bots.groupChat.composer.organizationPlugins')}<span>{t('bots.retry')}</span>
    </button>
    : !item ? <span className="my-1 flex items-center gap-2 rounded-lg border border-[var(--border-default)] px-3 py-2 text-13 text-[var(--text-secondary)]">
    <Puzzle size={16} aria-hidden />{t('bots.groupChat.composer.organizationPluginDenied')}
  </span> : <PluginCard plugin={item} onOpen={async () => {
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

export function GroupPluginCard({ plugin, organizationPluginId }: { plugin: GroupPluginPreview | null; organizationPluginId?: string }) {
  if (organizationPluginId) return <OrganizationPluginCard key={organizationPluginId} id={organizationPluginId} />;
  return plugin ? <PluginCard plugin={plugin} /> : null;
}

function PluginCard({ plugin, onOpen }: {
  plugin: GroupPluginPreview;
  onOpen?: () => void;
}) {
  const { t } = useTranslation();
  const open = useOpenGroupPlugin();
  return (
    <button type="button" className="my-1 flex w-72 max-w-full flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] text-left text-[var(--text-primary)] hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      onClick={event => { event.stopPropagation(); if (onOpen) onOpen(); else open(plugin.pluginId); }}>
      <span className="flex w-full items-start gap-3 p-3">
        <span className="flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-[var(--surface-chip)]">
          {plugin.icon ? <img src={plugin.icon} alt="" className="size-full object-contain" /> : <Puzzle size={22} aria-hidden />}
        </span>
        <span className="min-w-0">
          <span className="block truncate text-14 font-medium">{plugin.name}</span>
          {plugin.description && <span className="mt-1 line-clamp-2 break-words text-12 leading-[1.33] text-[var(--text-secondary)]">{plugin.description}</span>}
        </span>
      </span>
      <span className="flex w-full items-center gap-1 border-t border-[var(--border-default)] px-3 py-2 text-12 text-[var(--text-secondary)]">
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
