/**
 * Organization plugins the member creates or maintains. Read on page visit, owner change, explicit
 * refresh, when the review-change signal moves, and after a failure when the page recovers (the
 * caller moves `refreshKey`); never polled as a whole list.
 * Long lists are read in bounded batches; `nextCursor` lets the page continue instead of
 * silently truncating.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { PersonalPluginSummary } from '../../../../shared/pluginAuthor';
import { extractIpcError } from '@/utils/ipcError';
import { contributionErrorKey } from '../lib/useContributionPreview';

export type TeamPluginsState =
  | { status: 'loading'; plugins: PersonalPluginSummary[] | null; nextCursor: string | null }
  | { status: 'ready'; plugins: PersonalPluginSummary[]; nextCursor: string | null }
  /** Server predates author APIs: the team group is hidden. */
  | { status: 'unsupported' }
  | { status: 'failed'; plugins: PersonalPluginSummary[] | null; nextCursor: string | null; errorKey: string };

export function useTeamPlugins(
  enabled: boolean,
  ownerKey: string,
  /** Changes on explicit refresh and when organization review results change. */
  refreshKey: string | number,
): TeamPluginsState & { loadMore: () => void } {
  const [state, setState] = useState<{ owner: string; value: TeamPluginsState } | null>(null);
  const request = useRef(0);
  const current = state?.owner === ownerKey ? state.value : null;
  const previous = current && 'plugins' in current ? current : null;
  const latest = useRef(current);
  latest.current = current;
  // Owner and refresh key of the last first-page read; see the effect below.
  const readKey = useRef<string | null>(null);

  const read = useCallback((cursor: string | null, keep: PersonalPluginSummary[]) => {
    const id = ++request.current;
    // Re-reading the first page keeps what this account last showed — the list, and the publish
    // dialog's under-review marks that depend on it — until the answer replaces it; a failed re-read
    // keeps it too (engineering-conventions §7; MagicLizi review on #12495). `latest` only ever
    // holds this owner's state, so another account's list is never shown.
    const shown = latest.current && 'plugins' in latest.current ? latest.current : null;
    const shownFirstPage = { plugins: shown?.plugins ?? null, nextCursor: shown?.nextCursor ?? null };
    setState({ owner: ownerKey, value: { status: 'loading', ...(cursor ? { plugins: keep, nextCursor: cursor } : shownFirstPage) } });
    window.electronAPI.pluginAuthor.listPlugins(cursor ?? undefined).then(
      (page) => {
        if (request.current !== id) return;
        setState({ owner: ownerKey, value: { status: 'ready', plugins: [...keep, ...page.plugins], nextCursor: page.nextCursor } });
      },
      (error: unknown) => {
        if (request.current !== id) return;
        if (extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY') {
          setState({ owner: ownerKey, value: { status: 'unsupported' } });
          return;
        }
        setState({
          owner: ownerKey,
          value: {
            status: 'failed',
            ...(cursor ? { plugins: keep.length ? keep : null, nextCursor: cursor } : shownFirstPage),
            errorKey: contributionErrorKey(error),
          },
        });
      },
    );
  }, [ownerKey]);

  useEffect(() => {
    if (!enabled) return;
    // Enabled again (the list was hidden behind a detail) with nothing new: keep what was read. A read
    // cut off while hidden, or a failed one, is read again.
    const key = JSON.stringify([ownerKey, refreshKey]);
    if (readKey.current === key && latest.current?.status === 'ready') return;
    readKey.current = key;
    read(null, []);
    return () => {
      request.current += 1;
    };
  }, [enabled, read, refreshKey, ownerKey]);

  // After a failed page the same cursor is kept, so "load more" retries exactly that page.
  const loadMore = useCallback(() => {
    if ((previous?.status === 'ready' || previous?.status === 'failed') && previous.nextCursor) {
      read(previous.nextCursor, previous.plugins ?? []);
    }
  }, [previous, read]);

  if (!enabled) return { status: 'unsupported', loadMore };
  return { ...(current ?? { status: 'loading', plugins: null, nextCursor: null }), loadMore };
}
