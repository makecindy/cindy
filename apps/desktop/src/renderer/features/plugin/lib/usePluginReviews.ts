import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { PluginRatingStatistics, PluginRatingSummary, MyPluginReview, PluginReview, PluginReviewsPage, PluginReviewStars } from '@cindy/plugin-protocol';
import type { PluginMarketItem, PluginReviewTarget, PluginReviewTargetRequest } from '../../../../shared/pluginMarket';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { extractIpcError } from '@/utils/ipcError';

interface ReviewState {
  review?: MyPluginReview | null;
  authorPreview?: PluginReview['author'];
  summary?: PluginRatingSummary;
  page?: PluginReviewsPage;
  revision: number;
}
const EMPTY: ReviewState = { revision: 0 };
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
    if (!set!.size) { listeners.delete(key); states.delete(key); }
  };
}
function publish(target: PluginReviewTarget, patch: Partial<ReviewState>, owner: DataOwnerGeneration) {
  if (!isDataOwnerGenerationCurrent(owner)) return;
  const key = pluginReviewKey(target);
  states.set(key, { ...snapshot(key), ...patch });
  // Only user-opened targets are cached; retain at most 64 inactive views.
  for (const candidate of states.keys()) {
    if (states.size <= 64) break;
    if (candidate !== key && !listeners.has(candidate)) states.delete(candidate);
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

/** No network: rows consume the authorized list DTO and explicit successful mutations only. */
export function usePluginRatingStatistics(item: PluginMarketItem): PluginRatingStatistics | undefined {
  useOptionalDataOwnerGeneration();
  const key = item.reviewSource ? pluginReviewKey({ ...item.reviewSource, pluginId: item.pluginId }) : null;
  const state = useSyncExternalStore(useCallback(cb => subscribe(key, cb), [key]), useCallback(() => snapshot(key), [key]));
  const observed = useRef({ catalog: item.ratingStatistics, ignoredSummary: undefined as PluginRatingSummary | undefined });
  // A refreshed list/detail DTO supersedes an older local mutation projection.
  if (observed.current.catalog !== item.ratingStatistics) {
    observed.current = { catalog: item.ratingStatistics, ignoredSummary: state.summary };
  }
  return state.summary !== observed.current.ignoredSummary ? state.summary ?? item.ratingStatistics : item.ratingStatistics;
}

/** Mounted only inside an explicitly opened review surface. No persistent second source of truth. */
export function usePluginReviews(request: PluginReviewTargetRequest | PluginReviewTarget, includePublic = false, onChanged?: () => void) {
  const generation = useOptionalDataOwnerGeneration();
  const requestKey = JSON.stringify(request);
  const [resolved, setResolved] = useState<{ requestKey: string; target: PluginReviewTarget; owner: DataOwnerGeneration } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const pageFlight = useRef<object | null>(null);
  const [ready, setReady] = useState(false);
  const [reload, setReload] = useState(0);
  const target = resolved?.requestKey === requestKey && isDataOwnerGenerationCurrent(resolved.owner) ? resolved.target : null;
  const key = target ? pluginReviewKey(target) : null;
  const state = useSyncExternalStore(useCallback(cb => subscribe(key, cb), [key]), useCallback(() => snapshot(key), [key]));

  useEffect(() => {
    const owner = getDataOwnerGeneration();
    let active = true;
    setLoading(true); setReady(false); setError(null); setResolved(null);
    const current = () => active && isDataOwnerGenerationCurrent(owner);
    void (async () => {
      try {
        const input = JSON.parse(requestKey) as typeof request;
        const next = 'ownerKey' in input ? input : await window.electronAPI.pluginMarket.reviewTarget(input);
        if (!current()) return;
        if (includePublic) publish(next, { page: undefined }, owner);
        setResolved({ requestKey, target: next, owner });
        if (!next.installedVersion) {
          publish(next, { review: null, authorPreview: undefined }, owner);
          setReady(true);
          return;
        }
        const revision = snapshot(pluginReviewKey(next)).revision;
        const mine = await readOnce(`mine:${pluginReviewKey(next)}:${revision}`, () => window.electronAPI.pluginMarket.myReview(next));
        if (current()) {
          if (snapshot(pluginReviewKey(next)).revision === revision) publish(next, { review: mine.review, authorPreview: mine.authorPreview }, owner);
          setReady(true);
        }
      } catch (err) { if (current()) setError(pluginReviewErrorKey(err)); }
      finally { if (current()) setLoading(false); }
    })();
    return () => { active = false; };
  }, [requestKey, generation, reload, includePublic]);

  useEffect(() => {
    setLoadingMore(false);
    setPageError(null);
    return () => { pageFlight.current = null; };
  }, [key, generation, state.revision]);

  const loadPublic = useCallback(async (next: PluginReviewTarget, cursor: string | null = null) => {
    const owner = getDataOwnerGeneration();
    const revision = snapshot(pluginReviewKey(next)).revision;
    const page = await readOnce(`page:${pluginReviewKey(next)}:${revision}:${cursor ?? ''}`, () => window.electronAPI.pluginMarket.reviews(next, cursor));
    if (!isDataOwnerGenerationCurrent(owner) || snapshot(pluginReviewKey(next)).revision !== revision) return;
    const previous = snapshot(pluginReviewKey(next)).page;
    if (cursor && previous?.nextCursor !== cursor) return;
    const items = cursor && previous ? [...previous.items] : [];
    const ids = new Set(items.map(item => item.id));
    for (const item of page.items) {
      if (ids.has(item.id)) continue;
      ids.add(item.id);
      items.push(item);
    }
    publish(next, { page: { ...page, items, nextCursor: page.nextCursor === cursor ? null : page.nextCursor },
      summary: page.summary }, owner);
  }, []);

  useEffect(() => {
    if (!includePublic || !target || state.page) return;
    let active = true;
    const owner = getDataOwnerGeneration();
    void loadPublic(target).catch(err => { if (active && isDataOwnerGenerationCurrent(owner)) setError(pluginReviewErrorKey(err)); });
    return () => { active = false; };
  }, [includePublic, target, state.revision, state.page, loadPublic]);

  async function save(stars: PluginReviewStars, text: string, anonymous: boolean): Promise<boolean> {
    if (!target || !resolved || !isDataOwnerGenerationCurrent(resolved.owner) || busy || !ready) return false;
    const owner = resolved.owner;
    setBusy(true); setError(null);
    try {
      const result = await window.electronAPI.pluginMarket.putMyReview(target, { anonymous, stars, text });
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      publish(target, { review: result.review, summary: result.summary, page: undefined, revision: snapshot(pluginReviewKey(target)).revision + 1 }, owner);
      onChanged?.();
      return true;
    } catch (err) { if (isDataOwnerGenerationCurrent(owner)) setError(pluginReviewErrorKey(err)); return false; }
    finally { if (isDataOwnerGenerationCurrent(owner)) setBusy(false); }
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

  return { target, ...state, loading, ready, error, busy, loadingMore, pageError, save, loadMore,
    retry: () => setReload(value => value + 1) };
}
