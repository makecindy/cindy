import { useLayoutEffect, useMemo, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import type { PluginDetailMemory } from '../PluginDetailRecord';

type Position = { top: number; reviews: number };
type Visit = {
  owner: string;
  pluginId: string;
  origin: 'publishing' | 'plugin';
  publishing?: Position;
  plugin?: Position & { instanceId?: string; showingReviews: boolean; memory: PluginDetailMemory };
};

function reviewList(main: HTMLElement) {
  return main.querySelector<HTMLElement>('.plugin-detail-reviews-scroll, .plugin-author-reviews');
}

function readPosition(frame: HTMLDivElement | null): Position {
  const main = frame?.querySelector('main');
  return { top: main?.scrollTop ?? 0, reviews: main ? reviewList(main)?.scrollTop ?? 0 : 0 };
}

function restorePosition(frame: HTMLDivElement, position: Position) {
  const main = frame.querySelector('main');
  if (!main || (!position.top && !position.reviews)) return;
  const anchor = main.style.overflowAnchor;
  main.style.overflowAnchor = 'none';
  const restore = () => {
    const list = reviewList(main);
    main.scrollTop = position.top;
    if (list) list.scrollTop = position.reviews;
    return Math.abs(main.scrollTop - position.top) < 1 && Math.abs((list?.scrollTop ?? 0) - position.reviews) < 1;
  };
  const observer = new MutationObserver(() => { if (restore()) observer.disconnect(); });
  const events = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;
  function stop() {
    observer.disconnect();
    if (main) main.style.overflowAnchor = anchor;
    for (const event of events) frame.removeEventListener(event, stop, true);
  }
  if (!restore()) observer.observe(main, { childList: true, subtree: true });
  for (const event of events) frame.addEventListener(event, stop, true);
  return stop;
}

export function usePluginPublicationNavigation({ owner, publishingId, pluginId, instanceId, showingReviews, inCatalog }: {
  owner: string;
  publishingId: string | null;
  pluginId?: string;
  instanceId: string | null;
  showingReviews: boolean;
  inCatalog: boolean;
}) {
  const location = useLocation();
  const frame = useRef<HTMLDivElement>(null);
  const saved = useRef<Visit | undefined>(undefined);
  const visit = saved.current?.owner === owner && saved.current.pluginId === location.state?.publicationLink
    ? saved.current : undefined;
  const publishing = visit && publishingId === visit.pluginId ? visit : undefined;
  const plugin = visit && !publishingId && pluginId === visit.pluginId ? visit : undefined;
  const previous = plugin?.plugin?.instanceId === (instanceId ?? undefined) ? plugin?.plugin : undefined;
  const memory = useMemo<PluginDetailMemory>(() => previous?.memory ?? {}, [previous, owner, instanceId, pluginId, publishingId]);
  const position = publishing?.publishing ?? (previous?.showingReviews === showingReviews ? previous : undefined);

  useLayoutEffect(() => {
    if (inCatalog || saved.current?.owner !== owner) saved.current = undefined;
  }, [inCatalog, owner]);
  useLayoutEffect(() => {
    if (position && frame.current) return restorePosition(frame.current, position);
  }, [position]);

  return {
    frame,
    memory,
    backToPlugin: publishing?.origin === 'plugin' ? publishing.plugin : undefined,
    backToPublishing: plugin?.origin === 'publishing',
    leavePlugin(id: string) {
      saved.current = {
        ...plugin, owner, pluginId: id, origin: plugin?.origin ?? 'plugin',
        plugin: { ...readPosition(frame.current), instanceId: instanceId ?? undefined, showingReviews, memory: { ...memory } },
      };
    },
    leavePublishing(id: string) {
      saved.current = {
        ...publishing, owner, pluginId: id, origin: publishing?.origin ?? 'publishing',
        publishing: readPosition(frame.current),
      };
      return publishing?.plugin;
    },
  };
}
