import { Fragment, useEffect, useLayoutEffect, useReducer, useRef, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Button } from '@/components/ui/button';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import { isDownloadProgressActive } from '../../../../shared/downloadProgress';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';
import { usePluginInstallProgressMap } from './pluginInstallProgress';

const ROTATION_DURATION = 6_000;
const PUSH_DURATION = 960;
const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';
const CLOSED = '[hidden], [aria-hidden="true"], [data-state="closed"]';

export type PluginRecommendationOrder = {
  ids: string[];
  seenIds?: string[];
  featuredIds?: string[];
  shuffleOnEntry?: boolean;
};
export type PluginRecommendationDeck = { items: readonly PluginMarketItem[]; outgoingId?: string };

export function selectPluginRecommendationBatch(items: readonly PluginMarketItem[], ids: readonly string[]) {
  const byId = new Map(items.map(item => [item.pluginId, item]));
  const replacements = items.filter(item => !ids.includes(item.pluginId));
  return Array.from({ length: 3 }, (_, index) => byId.get(ids[index]!) ?? replacements.shift())
    .filter(item => item !== undefined);
}

function shuffleList<T>(items: readonly T[]) {
  const shuffled = [...items];
  for (let index = shuffled.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[other]] = [shuffled[other]!, shuffled[index]!];
  }
  return shuffled;
}

export function shufflePluginRecommendationBatch(
  items: readonly PluginMarketItem[],
  { ids: currentIds, seenIds = currentIds, featuredIds = [] }: PluginRecommendationOrder,
  mode: 'shuffle' | 'advance' | 'refill' = 'shuffle',
) {
  const candidateIds = new Set(items.map(item => item.pluginId));
  const current = new Set(currentIds);
  const seen = new Set([...seenIds, ...currentIds].filter(id => candidateIds.has(id)));
  const featured = new Set(featuredIds.filter(id => candidateIds.has(id)));
  if (featured.size === candidateIds.size) featured.clear();
  const shuffled = shuffleList([...candidateIds]);
  const unseen = shuffled.filter(id => !seen.has(id));
  const available = [...unseen, ...shuffled.filter(id => !current.has(id) && seen.has(id))];
  const waiting = (id: string) => !featured.has(id);
  const [large, upper, lower] = currentIds;
  let ids: string[];
  if (mode === 'refill' && large && upper && lower) {
    const lead = candidateIds.has(large) ? large : available.find(waiting) ?? shuffled.find(waiting) ?? available[0]!;
    const replacements = available.filter(id => id !== lead);
    const side = (id: string) => id !== lead && candidateIds.has(id) ? id : replacements.shift()!;
    ids = [lead, side(upper), side(lower)];
  } else if (mode === 'advance' && large && upper && lower) {
    const incoming = available.find(waiting) ?? available[0] ?? large;
    if (waiting(upper)) ids = [upper, lower, incoming];
    else if (waiting(lower)) ids = [lower, incoming, upper];
    else ids = [incoming, lower, upper];
  } else {
    const visible = shuffled.filter(id => current.has(id));
    const ranked = [...available, ...visible];
    const lead = ranked.find(id => id !== large && waiting(id)) ?? ranked.find(waiting) ?? ranked[0];
    ids = lead ? [lead, ...ranked.filter(id => id !== lead).slice(0, 2)] : [];
    const wouldAlternateTwoGroups = !unseen.length && available.length === 3 && visible.length === 3;
    if (wouldAlternateTwoGroups && lead && !current.has(lead)) {
      ids[2] = visible.find(id => id !== large)!;
    }
  }
  const keepSeen = mode === 'refill' || unseen.length >= (mode === 'advance' ? 1 : 3);
  const nextSeen = keepSeen ? [...new Set([...seen, ...ids])] : ids;
  return { ids, seenIds: nextSeen, featuredIds: [...featured] };
}

export function PluginRecommendationSlots({ loading, items, order, active, busy, trackInstallProgress = false, shuffle, renderItem }: {
  loading: boolean;
  items: readonly PluginMarketItem[];
  order: PluginRecommendationOrder;
  active: boolean;
  busy: boolean;
  trackInstallProgress?: boolean;
  shuffle?: { title: string; label: string; candidates: readonly PluginMarketItem[]; onChange(ids: string[]): void };
  renderItem(item: PluginMarketItem, featured: boolean, deck: PluginRecommendationDeck): ReactNode;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const progressRef = useRef<HTMLSpanElement>(null);
  const fixedWidth = useRef<number | null>(null);
  const outgoingIds = useRef<string[] | null>(null);
  const [, renderRotation] = useReducer(revision => revision + 1, 0);
  const slots = selectPluginRecommendationBatch(items, order.ids);
  const outgoing = outgoingIds.current;
  const deckItems = outgoing && shuffle
    ? shuffle.candidates.filter(item => outgoing.includes(item.pluginId) || order.ids.includes(item.pluginId))
    : items;
  const ready = active && !loading && slots.length === 3;
  const progress = usePluginInstallProgressMap();
  const blocked = busy || (trackInstallProgress && slots.some(item => {
    const phase = progress.get(item.pluginId)?.download.phase;
    return phase !== undefined && isDownloadProgressActive(phase);
  }));
  const blockedRef = useRef(blocked);
  const shuffleRef = useRef(shuffle);
  const synchronizeRef = useRef<((reset?: boolean) => void) | null>(null);
  const canShuffle = active && !loading && !blocked && !outgoingIds.current && (shuffle?.candidates.length ?? 0) > 3;

  function changeBatch(mode: 'shuffle' | 'refill' = 'shuffle') {
    if (!shuffle) return;
    Object.assign(order, shufflePluginRecommendationBatch(shuffle.candidates, order, mode));
    shuffle.onChange(order.ids);
    synchronizeRef.current?.(true);
  }

  useLayoutEffect(() => {
    shuffleRef.current = shuffle;
    blockedRef.current = blocked || !ready;
    if (ready && order.shuffleOnEntry) {
      order.shuffleOnEntry = false;
      if (shuffle && !blocked) {
        changeBatch();
        return;
      }
    }
    if (ready) {
      const ids = slots.map(item => item.pluginId);
      if (shuffle && order.ids.some(id => !shuffle.candidates.some(item => item.pluginId === id))) {
        changeBatch('refill');
        return;
      }
      order.ids = ids;
      order.seenIds = [...new Set([...(order.seenIds ?? []), ...ids])];
    }
    synchronizeRef.current?.();
  });

  useEffect(() => {
    const grid = gridRef.current;
    const track = progressRef.current;
    const clip = track?.parentElement;
    const featuredCard = grid?.querySelector<HTMLElement>('[data-featured="true"]');
    if (!grid || !featuredCard || !track || !clip || !ready ||
      typeof IntersectionObserver === 'undefined' || typeof ResizeObserver === 'undefined') return;
    const region = grid.closest<HTMLElement>('.plugin-catalog-recommendations') ?? grid;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    let inViewport = false;
    let hovered = region.matches(':hover');
    let focused = region.contains(document.activeElement);
    let clock: Animation | null = null;
    let preparing = false;
    let push: { ids: string[]; animations: Animation[] } | null = null;
    let disposed = false;
    const decoded = new WeakMap<HTMLImageElement, { source: string; ready: Promise<void> }>();
    const singleColumn = () => getComputedStyle(grid).getPropertyValue('--plugin-recommendation-columns').trim() === '1';
    const visible = () => !disposed && inViewport &&
      !document.hidden && !document.documentElement.hasAttribute(HIDDEN_ANIMATION_ATTR) &&
      !Array.from(document.querySelectorAll(OVERLAY)).some(overlay => !overlay.closest(CLOSED));
    const allowed = () => !blockedRef.current && !hovered && !focused && !reduceMotion?.matches && !singleColumn() && visible();

    function prepareIcons() {
      return Array.from(grid!.querySelectorAll<HTMLImageElement>('.plugin-recommendation-face img'), image => {
        const source = image.currentSrc || image.src;
        const existing = decoded.get(image);
        if (existing?.source === source) return existing.ready;
        const ready = image.decode?.().catch(() => undefined) ?? Promise.resolve();
        decoded.set(image, { source, ready });
        return ready;
      });
    }

    function clearPush() {
      const current = push;
      push = null;
      outgoingIds.current = null;
      current?.animations.forEach(animation => animation.cancel());
      clip!.hidden = !clock;
    }

    function cancelClock() {
      if (clock) {
        clock.onfinish = null;
        clock.cancel();
        clock = null;
      }
      clip!.hidden = true;
    }

    function synchronize() {
      if (disposed) return;
      const lead = order.ids[0];
      if (!push && lead && !order.featuredIds?.includes(lead) && featuredCard?.dataset.recommendationId === lead && visible()) {
        (order.featuredIds ??= []).push(lead);
      }
      if (!track?.animate || reduceMotion?.matches || singleColumn()) {
        cancelClock();
        if (push) { clearPush(); renderRotation(); }
        return;
      }
      const pushedIds = push?.ids;
      if (pushedIds && order.ids.some((id, index) => id !== pushedIds[index])) {
        if (clock) { clock.currentTime = 0; clock.pause(); }
        clearPush();
        renderRotation();
      }
      void prepareIcons();
      if (!clock) {
        clock = track!.animate([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], {
          duration: ROTATION_DURATION, easing: 'linear', fill: 'both',
        });
        clock.onfinish = synchronize;
        clip!.hidden = false;
      }
      if (!allowed()) {
        if (clock.playState === 'running') clock.pause();
      } else if (clock.playState === 'finished' ||
        (typeof clock.currentTime === 'number' && clock.currentTime >= ROTATION_DURATION)) {
        begin();
      } else if (clock.playState === 'paused') {
        clock.play();
      }
    }

    function begin() {
      if (!allowed() || preparing || push) return;
      const finishedClock = clock;
      preparing = true;
      void Promise.all(prepareIcons()).then(() => {
        preparing = false;
        if (!allowed() || !clock || clock !== finishedClock) return;
        const next = shuffleRef.current;
        const batch = next
          ? shufflePluginRecommendationBatch(next.candidates, order, 'advance')
          : { ids: [...order.ids.slice(1), order.ids[0]!] };
        const current = { ids: batch.ids, animations: [] as Animation[] };
        push = current;
        clip!.hidden = true;
        if (fixedWidth.current === null) {
          const box = grid!.getBoundingClientRect();
          if (box.height > 0) {
            fixedWidth.current = box.width;
            grid!.style.blockSize = `${box.height}px`;
          }
        }
        flushSync(() => {
          outgoingIds.current = order.ids;
          Object.assign(order, batch);
          next?.onChange(batch.ids);
          renderRotation();
        });
        const easing = getComputedStyle(grid!).getPropertyValue('--motion-ease-move').trim() || 'ease-in-out';
        for (const [index, card] of Array.from(grid!.querySelectorAll<HTMLElement>('.plugin-recommendation-card')).entries()) {
          const distance = index === 0 ? 100 : -100;
          const translate = (offset: number) => index === 2 ? `translateY(${offset}%)` : `translateX(${offset}%)`;
          for (const layer of card.querySelectorAll<HTMLElement>('[data-recommendation-layer]')) {
            const outgoing = layer.dataset.recommendationLayer === 'outgoing';
            const from = outgoing ? 0 : -distance;
            const to = outgoing ? distance : 0;
            current.animations.push(layer.animate(
              [{ transform: translate(from) }, { transform: translate(to) }],
              { duration: PUSH_DURATION, easing, fill: 'both' },
            ));
          }
        }
        const startTime = document.timeline?.currentTime;
        if (startTime != null) current.animations.forEach(animation => { animation.startTime = startTime; });
        void Promise.all(current.animations.map(animation => animation.finished.catch(() => undefined))).then(() => {
          if (push !== current) return;
          if (clock) { clock.currentTime = 0; clock.pause(); }
          flushSync(() => {
            outgoingIds.current = null;
            renderRotation();
          });
          clearPush();
          synchronize();
        });
      });
    }

    const intersection = new IntersectionObserver(([entry]) => {
      inViewport = Boolean(entry?.isIntersecting);
      synchronize();
    });
    intersection.observe(featuredCard);
    const resize = new ResizeObserver(() => {
      if (fixedWidth.current !== null && (singleColumn() || grid.getBoundingClientRect().width !== fixedWidth.current)) {
        fixedWidth.current = null;
        grid.style.blockSize = '';
      }
      synchronize();
    });
    resize.observe(grid);
    const overlayIn = (node: Node) => node instanceof Element && (node.matches(OVERLAY) || !!node.querySelector(OVERLAY));
    const overlays = new MutationObserver(records => {
      if (records.some(record => record.type === 'attributes'
        ? record.attributeName === HIDDEN_ANIMATION_ATTR || overlayIn(record.target)
        : Array.from(record.addedNodes).some(overlayIn) || Array.from(record.removedNodes).some(overlayIn))) {
        synchronize();
      }
    });
    overlays.observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['data-state', 'aria-hidden', 'hidden'],
    });
    overlays.observe(document.documentElement, { attributes: true, attributeFilter: [HIDDEN_ANIMATION_ATTR] });

    const enter = () => { hovered = true; synchronize(); };
    const leave = () => { hovered = false; synchronize(); };
    const focusIn = () => { focused = true; synchronize(); };
    const focusOut = (event: FocusEvent) => {
      focused = event.relatedTarget instanceof Node && region.contains(event.relatedTarget);
      synchronize();
    };
    region.addEventListener('pointerenter', enter);
    region.addEventListener('pointerleave', leave);
    region.addEventListener('focusin', focusIn);
    region.addEventListener('focusout', focusOut);
    document.addEventListener('visibilitychange', synchronize);
    reduceMotion?.addEventListener('change', synchronize);
    synchronizeRef.current = reset => {
      if (reset && clock) { clock.currentTime = 0; clock.pause(); }
      synchronize();
    };
    synchronize();

    return () => {
      disposed = true;
      synchronizeRef.current = null;
      cancelClock();
      clearPush();
      intersection.disconnect();
      resize.disconnect();
      overlays.disconnect();
      region.removeEventListener('pointerenter', enter);
      region.removeEventListener('pointerleave', leave);
      region.removeEventListener('focusin', focusIn);
      region.removeEventListener('focusout', focusOut);
      document.removeEventListener('visibilitychange', synchronize);
      reduceMotion?.removeEventListener('change', synchronize);
    };
  }, [ready, order]);

  return <>
    {shuffle ? <div className="mb-4 flex items-center justify-between gap-3">
      <h2 className="text-16 font-medium text-[var(--text-primary)]">{shuffle.title}</h2>
      <Button variant="secondary" size="sm" compact disabled={!canShuffle} onClick={event => {
        if (!canShuffle) return;
        changeBatch();
        if (event.detail > 0) event.currentTarget.blur();
      }}>{shuffle.label}</Button>
    </div> : null}
    <div ref={gridRef} className="plugin-recommendation-slots">
    {loading ? Array.from({ length: 3 }, (_, index) => <div key={index} aria-hidden="true" data-recommendation-placeholder
      className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]" />)
      : slots.map((item, index) => (
        <Fragment key={index}>
          {renderItem(item, index === 0, { items: deckItems, outgoingId: outgoing?.[index] })}
        </Fragment>
      ))}
    {ready ? <div className="plugin-recommendation-progress" hidden aria-hidden="true">
      <span ref={progressRef} className="plugin-recommendation-progress-line" />
    </div> : null}
    </div>
  </>;
}
