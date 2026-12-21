import { useCallback, useEffect, useRef, useState } from 'react';

import type { PersonalPluginSummary } from '../../../../shared/pluginAuthor';
import { extractIpcError } from '@/utils/ipcError';
import { contributionErrorKey } from '../lib/useContributionPreview';

const REUSE_TEAM_ICON_MAX_AGE_MS = 4 * 60_000;

type ReleaseWithIcon = NonNullable<PersonalPluginSummary['currentRelease']>;

function reuseFreshReleaseIcon<T extends ReleaseWithIcon | null | undefined>(
  previous: T,
  next: T,
  previousFetchedAt: number,
): T {
  if (!previous?.icon?.url || !next?.icon?.url) return next;
  if (Date.now() - previousFetchedAt >= REUSE_TEAM_ICON_MAX_AGE_MS) return next;
  if (
    previous.id === next.id &&
    previous.version === next.version &&
    previous.sha256 === next.sha256
  ) {
    return { ...next, icon: previous.icon };
  }
  return next;
}

function mergeTeamPlugins(
  previous: readonly PersonalPluginSummary[] | null | undefined,
  next: readonly PersonalPluginSummary[],
  previousFetchedAt: number,
): PersonalPluginSummary[] {
  if (!previous?.length) return [...next];
  const byId = new Map(previous.map((item) => [item.id, item]));
  return next.map((item) => {
    const existing = byId.get(item.id);
    if (!existing) return item;
    const currentRelease =
      reuseFreshReleaseIcon(existing.currentRelease, item.currentRelease, previousFetchedAt) ?? null;
    const pendingRelease = reuseFreshReleaseIcon(
      existing.pendingRelease,
      item.pendingRelease,
      previousFetchedAt,
    );
    const latestRelease = reuseFreshReleaseIcon(
      existing.latestRelease,
      item.latestRelease,
      previousFetchedAt,
    );
    if (
      currentRelease === item.currentRelease &&
      pendingRelease === item.pendingRelease &&
      latestRelease === item.latestRelease
    ) {
      return item;
    }
    return {
      ...item,
      currentRelease,
      ...(pendingRelease !== undefined ? { pendingRelease } : {}),
      ...(latestRelease !== undefined ? { latestRelease } : {}),
    };
  });
}

export type TeamPluginsState =
  | { status: 'loading'; plugins: PersonalPluginSummary[] | null; nextCursor: string | null }
  | { status: 'ready'; plugins: PersonalPluginSummary[]; nextCursor: string | null }
  | { status: 'unsupported' }
  | { status: 'failed'; plugins: PersonalPluginSummary[] | null; nextCursor: string | null; errorKey: string };

export function useTeamPlugins(
  enabled: boolean,
  ownerKey: string,
  refreshKey: string | number,
): TeamPluginsState & { loadMore: () => void } {
  const [state, setState] = useState<{ owner: string; value: TeamPluginsState } | null>(null);
  const request = useRef(0);
  const current = state?.owner === ownerKey ? state.value : null;
  const previous = current && 'plugins' in current ? current : null;
  const latest = useRef(current);
  latest.current = current;
  const lastFetchedAt = useRef(0);
  const readKey = useRef<string | null>(null);

  const read = useCallback((cursor: string | null, keep: PersonalPluginSummary[]) => {
    const id = ++request.current;
    const shown = latest.current && 'plugins' in latest.current ? latest.current : null;
    const shownFirstPage = { plugins: shown?.plugins ?? null, nextCursor: shown?.nextCursor ?? null };
    const previousFetchedAt = lastFetchedAt.current;
    setState({ owner: ownerKey, value: { status: 'loading', ...(cursor ? { plugins: keep, nextCursor: cursor } : shownFirstPage) } });
    window.electronAPI.pluginAuthor.listPlugins(cursor ?? undefined).then(
      (page) => {
        if (request.current !== id) return;
        lastFetchedAt.current = Date.now();
        setState({
          owner: ownerKey,
          value: {
            status: 'ready',
            plugins: cursor ? [...keep, ...page.plugins] : mergeTeamPlugins(shown?.plugins, page.plugins, previousFetchedAt),
            nextCursor: page.nextCursor,
          },
        });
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
    const key = JSON.stringify([ownerKey, refreshKey]);
    if (readKey.current === key && latest.current?.status === 'ready') return;
    readKey.current = key;
    read(null, []);
    return () => {
      request.current += 1;
    };
  }, [enabled, read, refreshKey, ownerKey]);

  const loadMore = useCallback(() => {
    if ((previous?.status === 'ready' || previous?.status === 'failed') && previous.nextCursor) {
      read(previous.nextCursor, previous.plugins ?? []);
    }
  }, [previous, read]);

  if (!enabled) return { status: 'unsupported', loadMore };
  return { ...(current ?? { status: 'loading', plugins: null, nextCursor: null }), loadMore };
}
