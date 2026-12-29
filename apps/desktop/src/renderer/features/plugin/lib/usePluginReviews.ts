import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { PluginRatingStatistics, PluginRatingSummary, MyPluginReview, PluginReview, PluginReviewsPage, PluginReviewStars } from '@cindy/plugin-protocol';
import type { PluginMarketItem, PluginReviewTarget, PluginReviewTargetRequest } from '../../../../shared/pluginMarket';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { PluginDetailMemoryContext } from '../PluginDetailRecord';

interface ReviewState {
  review?: MyPluginReview | null;
  authorPreview?: PluginReview['author'];
  summary?: PluginRatingSummary;
  page?: Omit<PluginReviewsPage, 'textCount' | 'unrepliedCount'>;
  textCount?: number;
  unrepliedCount?: number;
  textOnly: boolean;
  unreplied: boolean;
  filterRevision: number;
  revision: number;
  busy: boolean;
}
const EMPTY: ReviewState = { revision: 0, busy: false, textOnly: true, unreplied: false, filterRevision: 0 };
const states = new Map<string, ReviewState>();
const listeners = new Map<string, Set<() => void>>();
const flights = new Map<string, Promise<unknown>>();
let cacheOwner = getDataOwnerGeneration();
export function pluginReviewKey(target: Pick<PluginReviewTarget, 'ownerKey' | 'serverRoot' | 'pluginId'>): string {
  return JSON.stringify([target.ownerKey, target.serverRoot, target.pluginId]);
}
function ensureOwner() {
  if (!isDataOwnerGenerationCurrent(cacheOwner)) {
    states.clear();
    flights.clear();
    cacheOwner = getDataOwnerGeneration();
  }
}
function snapshot(key: string | null): ReviewState {
  ensureOwner();
  return key ? states.get(key) ?? EMPTY : EMPTY;
}
function subscribe(key: string | null, listener: () => void) {
  if (!key) return () => {};
  let set = listeners.get(key);
  if (!set) { set = new Set(); listeners.set(key, set); }
  set.add(listener);
  return () => {
    set!.delete(listener);
    if (!set!.size) {
      listeners.delete(key);
      if (!states.get(key)?.busy) states.delete(key);
    }
  };
}
function publish(target: PluginReviewTarget, patch: Partial<ReviewState>, owner: DataOwnerGeneration) {
  if (!isDataOwnerGenerationCurrent(owner)) return;
  const key = pluginReviewKey(target);
  states.set(key, { ...snapshot(key), ...patch });
  for (const candidate of states.keys()) {
    if (states.size <= 64) break;
    if (candidate !== key && !listeners.has(candidate) && !states.get(candidate)?.busy) states.delete(candidate);
  }
  listeners.get(key)?.forEach(listener => listener());
}
function readOnce<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const existing = flights.get(key);
  if (existing) return existing as Promise<T>;
  const flight = operation().finally(() => { if (flights.get(key) === flight) flights.delete(key); });
  flights.set(key, flight);
  return flight;
}
export function pluginReviewErrorKey(error: unknown): string {
  const code = extractIpcError(error)?.code;
  return code === 'PLUGIN_NOT_INSTALLED' ? 'settings.ghosts.reviews.notInstalled'
    : code === 'PERMISSION_DENIED' ? 'settings.ghosts.reviews.signIn' : 'settings.ghosts.reviews.loadFailed';
}

export function usePluginRatingStatistics(item: PluginMarketItem | null | undefined): PluginRatingStatistics | undefined {
  useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const key = item?.reviewSource ? pluginReviewKey({ ...item.reviewSource, pluginId: item.pluginId }) : null;
  const state = useSyncExternalStore(useCallback(cb => subscribe(key, cb), [key]), useCallback(() => snapshot(key), [key]));
  const catalog = item?.ratingStatistics;
  const observed = useRef({ catalog, ignoredSummary: undefined as PluginRatingSummary | undefined });
  if (observed.current.catalog !== catalog) {
    observed.current = { catalog, ignoredSummary: state.summary };
  }
  return state.summary !== observed.current.ignoredSummary ? state.summary ?? catalog : catalog;
}

export function usePluginReviews(
  request: PluginReviewTargetRequest | PluginReviewTarget,
  { includePublic = false, includeMine = true, initialTextOnly = true, initialUnreplied = false, onChanged, installedVersion, refreshKey }: {
    includePublic?: boolean; includeMine?: boolean; initialTextOnly?: boolean; initialUnreplied?: boolean; onChanged?: () => void; installedVersion?: string; refreshKey?: string;
  } = {},
) {
  const ownerGeneration = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const requestKey = JSON.stringify(request);
  const selectionKey = 'ownerKey' in request ? pluginReviewKey(request) : requestKey;
  const [resolved, setResolved] = useState<{
    requestKey: string; target: PluginReviewTarget; owner: DataOwnerGeneration; installedVersion?: string;
  } | null>(null);
  const loadedReview = useRef<{ scope: string; key: string; canReadMine: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [publicError, setPublicError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const pageFlight = useRef<object | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [reload, setReload] = useState(0);
  const target = resolved?.requestKey === requestKey && isDataOwnerGenerationCurrent(resolved.owner) ? resolved.target : null;
  const ready = Boolean(target && loaded && resolved?.installedVersion === installedVersion);
  const canWrite = includeMine && Boolean(target?.installedVersion && target.canReadOwnReview !== false);
  const key = target ? pluginReviewKey(target) : null;
  const state = useSyncExternalStore(useCallback(cb => subscribe(key, cb), [key]), useCallback(() => snapshot(key), [key]));
  const { busy, textOnly, textCount, unreplied, unrepliedCount } = state;
  const memory = useContext(PluginDetailMemoryContext);
  useLayoutEffect(() => {
    if (!memory || !includePublic || !key || !state.page || busy || unreplied) return;
    memory.reviews = { key, owner: ownerGeneration, page: state.page, textOnly, textCount };
    return () => { delete memory.reviews; };
  }, [memory, includePublic, key, ownerGeneration, state.page, textOnly, textCount, busy, unreplied]);

  useEffect(() => {
    const owner = getDataOwnerGeneration();
    const scope = JSON.stringify([selectionKey, owner.dataOwnerId, owner.generation, reload, includePublic, includeMine, initialTextOnly, initialUnreplied, refreshKey]);
    const previous = loadedReview.current?.scope === scope ? loadedReview.current : null;
    let active = true;
    if (!previous) setLoading(true);
    setLoaded(false);
    setError(null);
    setPublicError(null);
    const current = () => active && isDataOwnerGenerationCurrent(owner);
    void (async () => {
      try {
        const input = JSON.parse(requestKey) as typeof request;
        const next = 'ownerKey' in input ? input : await window.electronAPI.pluginMarket.reviewTarget(input);
        if (!current()) return;
        const key = pluginReviewKey(next);
        const canReadMine = next.canReadOwnReview !== false && Boolean(next.installedVersion || (includePublic && next.canReadOwnReview));
        const sameReview = previous?.key === key && previous.canReadMine === canReadMine;
        if (includePublic && !sameReview) {
          const saved = memory?.reviews;
          if (!reload && !initialUnreplied && saved?.key === key && isDataOwnerGenerationCurrent(saved.owner)) {
            publish(next, { page: saved.page, summary: saved.page.summary, textOnly: saved.textOnly, textCount: saved.textCount, unreplied: false }, owner);
          } else {
            publish(next, {
              page: undefined,
              textCount: undefined,
              unrepliedCount: undefined,
              textOnly: reload ? snapshot(key).textOnly : initialTextOnly,
              unreplied: reload ? snapshot(key).unreplied : initialUnreplied,
            }, owner);
          }
        }
        setResolved({ requestKey, target: next, owner, installedVersion });
        if (includeMine && !sameReview) {
          if (canReadMine) {
            const revision = snapshot(key).revision;
            const mine = await readOnce(`mine:${key}:${revision}`, () => window.electronAPI.pluginMarket.myReview(next));
            if (!current()) return;
            if (snapshot(key).revision === revision) publish(next, { review: mine.review, authorPreview: mine.authorPreview }, owner);
          } else if (includePublic) {
            publish(next, { review: null, authorPreview: undefined }, owner);
          }
        }
        loadedReview.current = { scope, key, canReadMine };
        setLoaded(true);
      } catch (err) { if (current()) setError(pluginReviewErrorKey(err)); }
      finally { if (current()) setLoading(false); }
    })();
    return () => { active = false; };
  }, [requestKey, selectionKey, ownerGeneration, reload, includePublic, includeMine, initialTextOnly, initialUnreplied, installedVersion, refreshKey, memory]);

  useEffect(() => {
    setLoadingMore(false);
    setPageError(null);
    return () => { pageFlight.current = null; };
  }, [key, ownerGeneration, state.revision, textOnly, unreplied]);

  function setTextOnly(checked: boolean) {
    if (!target || !resolved || busy || checked === textOnly) return;
    setPublicError(null);
    publish(target, { textOnly: checked, page: undefined, filterRevision: snapshot(key).filterRevision + 1 }, resolved.owner);
  }

  function setUnreplied(checked: boolean) {
    if (!target || !resolved || busy || checked === unreplied) return;
    setPublicError(null);
    publish(target, { unreplied: checked, page: undefined, filterRevision: snapshot(key).filterRevision + 1 }, resolved.owner);
  }

  const loadPublic = useCallback(async (next: PluginReviewTarget, cursor: string | null = null) => {
    const owner = getDataOwnerGeneration();
    const key = pluginReviewKey(next);
    const { revision, filterRevision } = snapshot(key);
    const { textCount, unrepliedCount, ...page } = await readOnce(`page:${key}:${revision}:${filterRevision}:${textOnly}:${unreplied}:${cursor ?? ''}`,
      () => unreplied
        ? window.electronAPI.pluginMarket.reviews(next, cursor, textOnly, { unreplied: true })
        : window.electronAPI.pluginMarket.reviews(next, cursor, textOnly));
    const latest = snapshot(key);
    if (!isDataOwnerGenerationCurrent(owner) || latest.revision !== revision ||
        latest.filterRevision !== filterRevision || latest.textOnly !== textOnly || latest.unreplied !== unreplied) return;
    const previous = latest.page;
    if (cursor ? previous?.nextCursor !== cursor : previous) return;
    const items = cursor && previous ? [...previous.items] : [];
    const ids = new Set(items.map(item => item.id));
    for (const item of page.items) {
      if (ids.has(item.id)) continue;
      ids.add(item.id);
      items.push(item);
    }
    publish(next, { page: { ...page, items, nextCursor: page.nextCursor === cursor ? null : page.nextCursor },
      summary: page.summary,
      ...(textCount === undefined ? {} : { textCount }),
      ...(unrepliedCount === undefined ? {} : { unrepliedCount }) }, owner);
  }, [textOnly, unreplied]);

  useEffect(() => {
    if (!includePublic || !target || !resolved || state.page) return;
    let active = true;
    const { owner } = resolved;
    setPublicError(null);
    void loadPublic(target).catch(err => { if (active && isDataOwnerGenerationCurrent(owner)) setPublicError(pluginReviewErrorKey(err)); });
    return () => { active = false; };
  }, [includePublic, target, resolved, state.revision, state.page, loadPublic]);

  async function save(stars: PluginReviewStars, text: string, anonymous: boolean): Promise<boolean> {
    if (!target || !canWrite || !resolved || !isDataOwnerGenerationCurrent(resolved.owner) || !ready) return false;
    const key = pluginReviewKey(target);
    if (snapshot(key).busy) return false;
    const owner = resolved.owner;
    publish(target, { busy: true }, owner);
    setError(null);
    try {
      const result = await window.electronAPI.pluginMarket.putMyReview(target, { anonymous, stars, text });
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      publish(target, { review: result.review, summary: result.summary, page: undefined, textCount: undefined, revision: snapshot(key).revision + 1 }, owner);
      onChanged?.();
      return true;
    } catch (err) { if (isDataOwnerGenerationCurrent(owner)) setError(pluginReviewErrorKey(err)); return false; }
    finally { publish(target, { busy: false }, owner); }
  }
  const nextCursor = state.page?.nextCursor;
  const loadMore = useCallback(async () => {
    if (!target || !nextCursor || busy || pageFlight.current || snapshot(pluginReviewKey(target)).page?.nextCursor !== nextCursor) return;
    const owner = getDataOwnerGeneration();
    const flight = {};
    pageFlight.current = flight;
    const current = () => pageFlight.current === flight && isDataOwnerGenerationCurrent(owner);
    setPageError(null);
    setLoadingMore(true);
    try { await loadPublic(target, nextCursor); }
    catch (err) { if (current()) setPageError(pluginReviewErrorKey(err)); }
    finally {
      if (current()) {
        pageFlight.current = null;
        setLoadingMore(false);
      }
    }
  }, [target, nextCursor, busy, loadPublic]);

  return { target, ...state, textOnly, setTextOnly, unreplied, unrepliedCount, setUnreplied, loading, ready, canWrite, error: error ?? publicError, loadingMore, pageError, save, loadMore,
    retry: () => setReload(value => value + 1) };
}
