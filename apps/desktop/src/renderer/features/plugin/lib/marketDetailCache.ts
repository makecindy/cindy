import type { PluginMarketDetail, PluginMarketItem } from '../../../../shared/pluginMarket';
import { mergePublicMarketPreview, type GroupPluginPreview, type PublicMarketPreview } from '@cindy/maker-shared/botGroupChat';
import { extractIpcError } from '@/utils/ipcError';

const PREFETCH_TTL_MS = 30_000;
const MAX_ENTRIES = 50;

export function marketItemSummary<T extends Partial<PluginMarketDetail>>(item: T): Omit<T, 'manifest' | 'readme' | 'updates'> {
  const summary = { ...item };
  delete summary.manifest;
  delete summary.readme;
  delete summary.updates;
  return summary;
}

export function retainMarketDetailIcon(detail: PluginMarketDetail, previous?: PluginMarketItem): PluginMarketDetail {
  return previous?.icon && previous.icon.sha256 === detail.icon?.sha256 && Date.parse(previous.icon.expiresAt) > Date.now()
    ? { ...detail, icon: previous.icon } : detail;
}

function contentKey(detail: PluginMarketDetail | undefined): string {
  if (!detail) return '';
  return JSON.stringify({ ...detail,
    usageStatistics: detail.usageStatistics ? { ...detail.usageStatistics, asOf: undefined } : undefined,
    icon: detail.icon ? { mimeType: detail.icon.mimeType, sha256: detail.icon.sha256, sizeBytes: detail.icon.sizeBytes } : null,
  });
}

export function marketDetailAccessRejected(error: unknown): boolean {
  return ['NOT_FOUND', 'PERMISSION_DENIED', 'PRECONDITION_FAILED', 'GHOST_FILE_INVALID',
    'PLUGIN_NAMESPACE_CLIENT_REQUIRED', 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE',
    'PLUGIN_NAMESPACE_CONFIG_REQUIRED', 'PLUGIN_LIST_CHANGED', 'UNSUPPORTED_CAPABILITY',
  ].includes(extractIpcError(error)?.code ?? '');
}

type DetailFields = { includeUpdates?: boolean; includeReadme?: boolean };
type DetailEntry = {
  value?: PluginMarketDetail;
  updatedAt: number;
  preview?: PublicMarketPreview;
  accept: () => boolean;
  pending?: Promise<PluginMarketDetail>;
  pendingFields?: DetailFields;
};

class MarketDetailCache {
  private entries = new Map<string, DetailEntry>();
  private prefetchPending: Promise<unknown> | null = null;

  private touch(id: string, entry: DetailEntry) {
    this.entries.delete(id);
    this.entries.set(id, entry);
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
  }

  peek(id: string): PluginMarketDetail | undefined {
    const entry = this.entries.get(id);
    if (entry) this.touch(id, entry);
    return entry?.value;
  }

  rememberPreview(plugin: GroupPluginPreview, at: number, url?: string) {
    const entry: DetailEntry = this.entries.get(plugin.pluginId) ?? { updatedAt: 0, accept: () => true };
    entry.preview = mergePublicMarketPreview(entry.preview, plugin, at, MAX_ENTRIES, url);
    this.touch(plugin.pluginId, entry);
  }

  publicItem(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    const { value, updatedAt, preview } = entry;
    const since = Date.now() - PREFETCH_TTL_MS;
    if (value && value.scope === 'public' && value.sourceType === 'server' && value.pluginId === id &&
      updatedAt > since && updatedAt >= (preview?.at ?? 0)) return { item: value, at: updatedAt };
    if (preview && preview.at > since) return { item: preview.plugin, at: preview.at };
  }

  publicShare(url: string) {
    const since = Date.now() - PREFETCH_TTL_MS;
    for (const { preview } of this.entries.values()) {
      if (preview?.shares.some(link => link.url === url && link.at > since)) return preview.plugin;
    }
  }

  isFresh(id: string): boolean {
    const entry = this.entries.get(id);
    return Boolean(entry?.value && Date.now() - entry.updatedAt < PREFETCH_TTL_MS);
  }

  invalidate(id: string): void {
    this.entries.delete(id);
  }

  prefetch(id: string, load: () => Promise<PluginMarketDetail>, isCurrent: () => boolean, fields: DetailFields): void {
    if (this.prefetchPending || this.isFresh(id)) return;
    const pending = this.load(id, load, 'prefetch', isCurrent, fields).catch(() => undefined).finally(() => {
      if (this.prefetchPending === pending) this.prefetchPending = null;
    });
    this.prefetchPending = pending;
  }

  load(id: string, load: () => Promise<PluginMarketDetail>, mode: 'open' | 'prefetch' | 'refresh' | 'background' = 'open', accept: () => boolean = () => true, fields: DetailFields = {}): Promise<PluginMarketDetail> {
    const existing = this.entries.get(id);
    if (existing?.pending) {
      if (mode !== 'prefetch') existing.accept = accept;
      if ((fields.includeUpdates && !existing.pendingFields?.includeUpdates) ||
        (fields.includeReadme !== false && existing.pendingFields?.includeReadme === false)) {
        return existing.pending.then(value => accept() ? this.load(id, load, mode, accept, fields) : value);
      }
      return existing.pending;
    }
    if ((mode === 'open' || mode === 'prefetch') && existing?.value && this.isFresh(id) &&
      (!fields.includeUpdates || existing.value.updates !== undefined) &&
      (!fields.includeReadme || existing.value.readme !== undefined)) {
      return Promise.resolve(existing.value);
    }
    const entry = existing ?? { updatedAt: 0, accept };
    entry.accept = accept;
    this.touch(id, entry);
    const pending = load().then(value => {
      if (!entry.accept()) {
        if (this.entries.get(id) === entry) {
          if (entry.preview) {
            entry.value = undefined;
            entry.updatedAt = 0;
          } else this.entries.delete(id);
        }
        return value;
      }
      const previous = entry.value;
      const next = previous?.releaseId === value.releaseId ? {
        ...value,
        ...(value.updates === undefined && previous.updates !== undefined ? { updates: previous.updates } : {}),
        ...(fields.includeReadme === false && previous.readme !== undefined ? { readme: previous.readme } : {}),
      } : value;
      if (mode === 'refresh' || contentKey(previous) !== contentKey(next)) entry.value = next;
      entry.updatedAt = Date.now();
      return entry.value!;
    }).catch(error => {
      if (((!entry.value && !entry.preview) || marketDetailAccessRejected(error)) && this.entries.get(id) === entry) this.entries.delete(id);
      throw error;
    }).finally(() => { entry.pending = undefined; entry.pendingFields = undefined; });
    entry.pending = pending;
    entry.pendingFields = fields;
    return pending;
  }
}

let active: { scope: string; cache: MarketDetailCache } | undefined;

export function peekMarketDetailCache(scope: string) {
  return active?.scope === scope ? active.cache : undefined;
}

export function marketDetailCacheFor(scope: string): MarketDetailCache {
  if (active?.scope !== scope) active = { scope, cache: new MarketDetailCache() };
  return active.cache;
}
