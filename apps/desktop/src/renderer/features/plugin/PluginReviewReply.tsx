import { useCallback, useEffect, useState } from 'react';
import type { PluginReview, ReviewFeedback } from '@cindy/plugin-protocol';
import type { PluginReviewTarget } from '../../../shared/pluginMarket';
import { usePluginReviewUpdates } from '@/contexts/PluginReviewUpdatesContext';
import { pluginReviewKey } from './lib/usePluginReviews';
import type { PluginQuestionDetails } from './PluginAskCindy';
import { PluginDiscussion } from './PluginDiscussion';

type Review = Pick<PluginReview, 'id' | 'updatedAt' | 'text' | 'anonymous' | 'author'> & { version?: string };

export function useReviewFeedback(target: PluginReviewTarget | null, plugin: PluginQuestionDetails, rows: Review[], extra: string[] = [], refreshKey?: string) {
  const { feedback = [] } = usePluginReviewUpdates();
  const [retry, reload] = useState(0);
  const [data, setData] = useState(() => ({
    key: '', cacheKey: '', rows: new Map<string, ReviewFeedback>(), ids: new Set<string>(),
  }));
  const [failed, setFailed] = useState(false);
  const versions = new Map(rows.filter(row => row.text).map(row => [row.id, row.updatedAt]));
  for (const id of extra) if (!versions.has(id)) versions.set(id, '');
  const pending = feedback.filter(item => item.pluginId === target?.pluginId);
  const stamps = new Map(pending.map(n => [n.id, n.revision]));
  const key = target ? pluginReviewKey(target) : '';
  const cacheKey = JSON.stringify([key, retry, refreshKey]);
  const cached = data.cacheKey === cacheKey ? data.ids : undefined;
  const batch: [string, string, string | null][] = [];
  for (const [id, date] of versions) {
    const revision = stamps.get(id);
    if (cached?.has(id + ':' + date) && (!revision || cached.has(revision))) continue;
    batch.push([id, date, revision ?? null]);
    if (batch.length === 50) break;
  }
  const query = batch.length ? JSON.stringify(batch) : '';
  const refresh = useCallback(() => reload(value => value + 1), []);
  const reloadReview = useCallback((id: string) => setData(prev => {
    const ids = new Set(prev.ids);
    for (const value of ids) if (value.startsWith(id + ':')) ids.delete(value);
    return { ...prev, ids };
  }), []);
  useEffect(() => {
    if (!key || !versions.size) return;
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [key, versions.size, refresh]);
  useEffect(() => {
    const api = window.electronAPI.pluginMarket?.feedback;
    setFailed(false);
    if (!target || !api || !key || !query) return;
    const requested: typeof batch = JSON.parse(query);
    let cancelled = false;
    void api(target, requested.map(([id]) => id)).then(items => {
      if (cancelled || !items) return;
      setData(prev => {
        const rows = new Map(prev.key === key ? prev.rows : []);
        const ids = new Set(prev.cacheKey === cacheKey ? prev.ids : []);
        for (const [id, date, revision] of requested) {
          ids.add(id + ':' + date);
          if (revision) ids.add(revision);
          rows.delete(id);
        }
        for (const item of items) if (item.pluginId === target.pluginId) rows.set(item.id, item);
        return { key, cacheKey, rows, ids };
      });
    }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [key, target, cacheKey, query]);
  const ready = Boolean(key) && data.key === key;
  const loading = Boolean(key && query && !failed);
  const byId = ready ? data.rows : new Map<string, ReviewFeedback>();
  const forReview = (review: Review) => {
    const item = byId.get(review.id);
    return item && item.updatedAt === review.updatedAt && review.text ? item : null;
  };
  return { target, plugin, byId, forReview, ready, failed, loading, refresh, reloadReview };
}

export function PluginReviewReply({ state, review, allowAsk = true }: {
  state: ReturnType<typeof useReviewFeedback>; review: Review; allowAsk?: boolean;
}) {
  const { target } = state;
  const current = state.forReview(review);
  if (!target || !current?.thread) return null;
  return <PluginDiscussion key={pluginReviewKey(target) + current.thread.revision} target={target} entry={current}
    review={review} thread={current.thread} plugin={state.plugin} allowAsk={allowAsk}
    onPosted={() => state.reloadReview(current.id)} />;
}
