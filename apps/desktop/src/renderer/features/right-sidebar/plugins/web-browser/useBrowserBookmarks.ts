import { useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { normalizePersistableFavicon } from '../../../../../shared/faviconPersistence';

export interface BrowserBookmark {
  url: string;
  title: string;
  favicon: string | null;
}

export function bookmarkUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || !['https:', 'http:'].includes(url.protocol)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function bookmarkFavicon(value: string) {
  const icon = normalizePersistableFavicon(value);
  if (!icon) return null;
  return icon.startsWith('data:image/') ? icon : bookmarkUrl(icon);
}

function storageKey() {
  return 'xdt:browserBookmarks:v1:' + (getDataOwnerGeneration().dataOwnerId ?? 'none');
}

function read(key: string) {
  try {
    return localStorage.getItem(key) ?? '[]';
  } catch {
    return null;
  }
}

function parse(raw: string | null): BrowserBookmark[] | null {
  if (!raw) return null;
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries)) return null;
    return entries.filter(
      (item) =>
        typeof item?.url === 'string' &&
        bookmarkUrl(item.url) === item.url &&
        typeof item.title === 'string' &&
        item.title.trim() &&
        (item.favicon === null ||
          (typeof item.favicon === 'string' &&
            bookmarkFavicon(item.favicon) === item.favicon)),
    );
  } catch {
    return null;
  }
}

const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === storageKey()) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useBrowserBookmarks() {
  const { t } = useTranslation();
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = storageKey();
  const raw = useSyncExternalStore(subscribe, () => read(key));
  const entries = useMemo(() => parse(raw), [raw]);

  async function update(change: (current: BrowserBookmark[]) => BrowserBookmark[]) {
    try {
      const saved = await navigator.locks.request(key, () => {
        if (!isDataOwnerGenerationCurrent(owner)) return false;
        const current = parse(read(key));
        if (!current) throw new Error();
        const next = change(current);
        if (next.length) localStorage.setItem(key, JSON.stringify(next));
        else localStorage.removeItem(key);
        return true;
      });
      if (!saved || !isDataOwnerGenerationCurrent(owner)) return false;
      for (const notify of listeners) notify();
      return true;
    } catch {
      if (isDataOwnerGenerationCurrent(owner)) {
        toast.error(t('rightSidebar.browser.bookmarks.failed'));
      }
      return false;
    }
  }

  return {
    entries: entries ?? [],
    unavailable: entries === null,
    async add(page: BrowserBookmark) {
      const url = bookmarkUrl(page.url);
      if (!url) return false;
      const title = page.title.trim() || new URL(url).hostname;
      const favicon = bookmarkFavicon(page.favicon ?? '');
      return update((items) =>
        items.some((item) => item.url === url) ? items : [{ url, title, favicon }, ...items],
      );
    },
    async edit(url: string, title: string | null) {
      if (title === null) return update((items) => items.filter((item) => item.url !== url));
      if (!title.trim()) return false;
      return update((items) =>
        items.map((item) => (item.url === url ? { ...item, title: title.trim() } : item)),
      );
    },
  };
}
