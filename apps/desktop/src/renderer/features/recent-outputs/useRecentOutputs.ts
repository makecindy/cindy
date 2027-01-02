import { useCallback, useEffect, useRef, useState } from 'react';

import { useSessionRunningStatus } from '@/hooks/useSessionRunningStatus';
import { recentOutputs } from '@/lib/messageService';
import type { RecentOutputItem } from '../../../shared/recentOutputs';
import {
  appendOlderPage,
  EMPTY_RECENT_OUTPUTS,
  replaceNewest,
  type RecentOutputsList,
} from './recentOutputsList';

const PAGE_SIZE = 40;
const SEARCH_DELAY_MS = 200;
const REFRESH_DELAY_MS = 1_000;

interface ViewState {
  query: string;
  list: RecentOutputsList;
  started: boolean;
  loading: boolean;
  failed: boolean;
}

export interface RecentOutputsView {
  items: RecentOutputItem[];
  query: string;
  started: boolean;
  loading: boolean;
  failed: boolean;
  hasMore: boolean;
  loadMore: () => void;
  recheck: (item: RecentOutputItem) => Promise<void>;
}

const INITIAL: ViewState = {
  query: '',
  list: EMPTY_RECENT_OUTPUTS,
  started: false,
  loading: true,
  failed: false,
};

export function useRecentOutputs(search: string, ownerId: string | null): RecentOutputsView {
  const [state, setState] = useState<ViewState>(INITIAL);
  const stateRef = useRef(state);
  const generationRef = useRef(0);
  const loadingRef = useRef(false);
  const refreshingRef = useRef(false);
  const ownerRef = useRef(ownerId);

  const update = useCallback((next: ViewState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const load = useCallback(async (query: string, restart: boolean) => {
    if (!restart && loadingRef.current) return;
    const generation = restart ? ++generationRef.current : generationRef.current;
    const isCurrent = () => generation === generationRef.current;
    loadingRef.current = true;
    update({ ...stateRef.current, loading: true, failed: false });
    let base = restart ? EMPTY_RECENT_OUTPUTS : stateRef.current.list;
    const target = base.items.length + PAGE_SIZE;
    try {
      do {
        const page = await recentOutputs({
          limit: PAGE_SIZE,
          before: base.cursor,
          ...(query ? { query } : {}),
        });
        if (!isCurrent()) return;
        const list = appendOlderPage(base === EMPTY_RECENT_OUTPUTS ? base : stateRef.current.list, page);
        update({ query, list, started: true, loading: true, failed: false });
        base = list;
      } while (base.cursor && base.items.length < target);
      loadingRef.current = false;
      update({ ...stateRef.current, loading: false });
    } catch {
      if (!isCurrent()) return;
      loadingRef.current = false;
      const list = base === EMPTY_RECENT_OUTPUTS ? base : stateRef.current.list;
      update({ query, list, started: true, loading: false, failed: true });
    }
  }, [update]);

  const refresh = useCallback(async () => {
    if (refreshingRef.current || loadingRef.current || !stateRef.current.started) return;
    const generation = generationRef.current;
    const { query, list, failed } = stateRef.current;
    if (failed && !list.items.length) {
      void load(query, true);
      return;
    }
    refreshingRef.current = true;
    try {
      const known = list.items[0]?.createdAt ?? 0;
      let newest = EMPTY_RECENT_OUTPUTS;
      do {
        const page = await recentOutputs({
          limit: PAGE_SIZE,
          before: newest.cursor,
          ...(query ? { query } : {}),
        });
        if (generation !== generationRef.current) return;
        newest = appendOlderPage(newest, page);
      } while (newest.cursor && newest.cursor.createdAt >= known);
      update({ ...stateRef.current, list: replaceNewest(stateRef.current.list, newest) });
    } catch {
      return;
    } finally {
      refreshingRef.current = false;
    }
  }, [load, update]);

  const query = search.trim();
  useEffect(() => {
    if (ownerRef.current !== ownerId) {
      ownerRef.current = ownerId;
      update(INITIAL);
    }
    const isFirst = !stateRef.current.started;
    const timer = setTimeout(() => void load(query, true), isFirst ? 0 : SEARCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
      generationRef.current += 1;
      loadingRef.current = false;
    };
  }, [load, ownerId, query, update]);

  useEffect(() => {
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  const { runningSessionIds } = useSessionRunningStatus(undefined, { registerViewed: false });
  const runningRef = useRef<ReadonlySet<string>>(runningSessionIds);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const finished = [...runningRef.current].some((id) => !runningSessionIds.has(id));
    runningRef.current = runningSessionIds;
    if (!finished) return;
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => void refresh(), REFRESH_DELAY_MS);
  }, [refresh, runningSessionIds]);
  useEffect(() => () => {
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
  }, []);

  const loadMore = useCallback(() => {
    const current = stateRef.current;
    if (current.failed ? !loadingRef.current : current.started && current.list.cursor) {
      void load(current.query, current.failed && !current.list.items.length);
    }
  }, [load]);

  const recheck = useCallback(async (item: RecentOutputItem) => {
    const page = await recentOutputs({
      limit: PAGE_SIZE,
      before: { createdAt: item.createdAt + 1, id: ' ' },
      query: item.name.slice(0, 200),
    }).catch(() => null);
    if (!page) return;
    const found = page.items.find((candidate) => candidate.key === item.key);
    const { list } = stateRef.current;
    update({
      ...stateRef.current,
      list: {
        ...list,
        items: list.items.map((candidate) =>
          candidate.key === item.key ? { ...candidate, missing: found?.missing ?? true } : candidate),
      },
    });
  }, [update]);

  return {
    items: state.list.items,
    query: state.query,
    started: state.started,
    loading: state.loading,
    failed: state.failed,
    hasMore: state.list.cursor !== null,
    loadMore,
    recheck,
  };
}
