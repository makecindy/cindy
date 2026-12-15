import {
  Fragment,
  type CSSProperties,
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { isDesktopOwnUserBubble } from '@/appearance/userBubblePreference';
import { formatAbsolute } from '@/hooks/useRelativeTime';
import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';
import { hookTaskCardHeading, ImIcon, usePluginRelayPlatform } from './HookTaskCard';
import { OrcaMessageHeading } from './OrcaMessageHeading';
import { MessageSourceLabels, QueueSourceDeviceTag } from './MessageSourceLabels';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';

import { useNavigationKeyListener } from './useNavigationKeyListener';
import {
  NAV_RAIL_ACTIVE_FUDGE_PX,
  NAV_RAIL_MIN_AVAIL_HEIGHT_PX,
  NAV_RAIL_MIN_ENTRIES,
  NAV_RAIL_PROMPT_MAX_CHARS,
  nearestOwnNavIndex,
  previousOwnNavIndex,
  NAV_RAIL_RANGE_BOTTOM_EDGE_PX,
  hasNavRailRoom,
  pickActiveNavId,
  pickVisibleNavRange,
  planNavRailWindow,
  planNavRailTickWidth,
  pickScrubEdgeDirection,
  planNavRailTickProgress,
  stepNavRailWindow,
  type NavRailEntry,
} from './messageNavRailModel';
import { forwardNavRailWheel } from './messageNavRailWheel';
import { useMessageNavRailOnlyOwnPreference } from '@/hooks/useMessageNavRailOnlyOwnPreference';

const PENDING_SAFETY_MS = 3000;
const NAV_RAIL_IDLE_HIDE_MS = 2000;
const NAV_RAIL_IDLE_OPACITY = 0.4;
const NAV_RAIL_TICK_OPACITY = 0.65;
const FILTER_SLOT_PX = 26;
const WAKE_GUTTER_PX = 48;
const RAIL_TOP_PX = 28;
const RAIL_BOTTOM_EXTRA_PX = 16;
const SCRUB_ADVANCE_INTERVAL_MS = 30;

export interface MessageNavRailProps {
  entries: NavRailEntry[];
  scrollRef: { readonly current: HTMLDivElement | null };
  contentMaxWidth: number;
  getContentMaxWidth?: () => number;
  bottomOffset: number;
  onJump: (clientId: string) => void;
  onNavCoverageChange?: (covers: boolean) => void;
  resetKey?: string;
  sessionId?: string;
  viewerAccountId?: string | null;
  remoteDeviceId?: string;
}

function PreviewHeading({ entry, sessionId }: { entry: NavRailEntry; sessionId?: string }) {
  const { t } = useTranslation();
  const { sourceDevice, sourcePlugin, automationOrigin, sharedAuthorName, hookSource, createdAt } = entry.sender;
  const authorName = entry.responderName ?? sharedAuthorName;
  const { name: relayPlatformName } = usePluginRelayPlatform(hookSource?.im, sourcePlugin, sessionId);
  const time = formatAbsolute(createdAt);
  let author;
  if (entry.isOwn) {
    author = <>{t('chat.messageNavRail.you')}{sourceDevice && <QueueSourceDeviceTag device={sourceDevice} separator />}</>;
  } else {
    const labels = (origin?: typeof automationOrigin) => (
      <MessageSourceLabels automationOrigin={origin} sourceDevice={sourceDevice} sourcePlugin={sourcePlugin}
        hostSessionId={sessionId} align="start" />
    );
    author = (
      <>
        {authorName && <span className="truncate">{authorName}</span>}
        {entry.orcaSource ? (
          <>{labels(automationOrigin)}<OrcaMessageHeading source={entry.orcaSource} origin={automationOrigin} /></>
        ) : hookSource ? (
          <>{labels()}<ImIcon im={relayPlatformName ? '' : hookSource.im} /><span className="truncate">{hookTaskCardHeading(hookSource.im, hookSource.origin, t, relayPlatformName).label}</span></>
        ) : labels(automationOrigin)}
      </>
    );
  }
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
      <SessionNavigationModeProvider mode="sidebar-embedded">{author}</SessionNavigationModeProvider>
      {entry.isAnswer && <span className="shrink-0 text-[var(--text-tertiary)]">{t('chat.messageNavRail.answeredQuestion')}</span>}
      {time && <time dateTime={createdAt} title={time} className="shrink-0 text-[var(--text-tertiary)]">· {time.slice(11, 16)}</time>}
    </div>
  );
}

function NavRailPreview({ entry, preview, sessionId, viewerAccountId, remoteDeviceId, preserveDuringScrub = false }: {
  entry: NavRailEntry;
  preview: string;
  sessionId?: string;
  viewerAccountId?: string | null;
  remoteDeviceId?: string;
  preserveDuringScrub?: boolean;
}) {
  if (!preview) return null;
  const ownBubble = !entry.isAnswer && !entry.orcaSource && isDesktopOwnUserBubble(entry.sender, {
    accountId: viewerAccountId ?? null,
    remoteDeviceId,
  });
  const showBubbleFrame = entry.isOwn || ownBubble;
  return (
    <Tooltip.Content
      side="right"
      onPointerDownOutside={preserveDuringScrub ? event => {
        const target = event.detail.originalEvent.target;
        if (target instanceof Element && target.closest('[data-message-nav-index]')) event.preventDefault();
      } : undefined}
      className={cn(
        'max-w-[380px] break-normal px-3 py-2',
        'border-[var(--border-default)] bg-[hsl(var(--popover))] text-[hsl(var(--popover-foreground))]',
        'dark:border-[var(--border-default)]',
      )}
    >
      <div className="flex max-w-[344px] flex-col gap-1">
        <PreviewHeading entry={entry} sessionId={sessionId} />
        <span className={cn('text-13', showBubbleFrame
          ? cn(
            ownBubble && 'chat-own-bubble',
            'max-w-full self-start rounded-xl border border-[var(--msg-user-border)] bg-[var(--msg-user-bg)] px-2.5 py-1 font-medium text-[var(--msg-user-text)]',
          )
          : 'truncate text-[var(--text-secondary)]')}>
          {showBubbleFrame ? <span className="line-clamp-2 whitespace-normal break-words">{preview}</span> : preview}
        </span>
        {entry.answerExcerpt ? (
          <span className="line-clamp-3 whitespace-normal break-normal text-13 leading-relaxed text-[var(--text-tertiary)]">
            {entry.answerExcerpt}
          </span>
        ) : null}
      </div>
    </Tooltip.Content>
  );
}

export const MessageNavRail = memo(function MessageNavRail({
  entries,
  scrollRef,
  contentMaxWidth,
  getContentMaxWidth,
  bottomOffset,
  onJump,
  onNavCoverageChange,
  resetKey,
  sessionId,
  viewerAccountId,
  remoteDeviceId,
}: MessageNavRailProps) {
  const { t } = useTranslation();
  const previewDescriptionPrefix = useId();

  const mixed = useMemo(() => entries.some(e => e.isOwn) && entries.some(e => !e.isOwn), [entries]);
  const [onlyOwn, setOnlyOwn] = useMessageNavRailOnlyOwnPreference();
  const filtered = mixed && onlyOwn;
  const [railHovered, setRailHovered] = useState(false);
  const [filterFocused, setFilterFocused] = useState(false);
  const [filteredPreviewOpen, setFilteredPreviewOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [visibleRange, setVisibleRange] = useState<{ startId: string; endId: string } | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [scrubId, setScrubId] = useState<string | null>(null);
  const [hasRoom, setHasRoom] = useState(false);
  const [availHeight, setAvailHeight] = useState(0);
  const [awake, setAwake] = useState(true);
  const [scrubBandStart, setScrubBandStart] = useState<number | null>(null);

  const rafRef = useRef<number | null>(null);
  const pendingTimerRef = useRef<number | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const hoveringRef = useRef(false);
  const railRef = useRef<HTMLElement | null>(null);
  const scrubRef = useRef<{
    pointerId: number;
    startY: number;
    moved: boolean;
    lastJumpedIndex: number | null;
    button: HTMLButtonElement;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const anchorStartRef = useRef<number | null>(null);
  const scrubBandRef = useRef<number | null>(null);
  const scrubAdvanceRef = useRef<{ dir: number; raf: number | null; lastStepAt: number }>({
    dir: 0,
    raf: null,
    lastStepAt: 0,
  });
  const detachScrubEndRef = useRef<(() => void) | null>(null);
  const containerLeftRef = useRef(0);
  const measureIdsRef = useRef<{ source: readonly NavRailEntry[] | null; ids: string[] }>({
    source: null,
    ids: [],
  });
  if (measureIdsRef.current.source !== entries) {
    measureIdsRef.current = { source: entries, ids: entries.map((e) => e.id) };
  }
  const contentMaxWidthRef = useRef(contentMaxWidth);
  contentMaxWidthRef.current = contentMaxWidth;
  const getContentMaxWidthRef = useRef(getContentMaxWidth);
  getContentMaxWidthRef.current = getContentMaxWidth;
  const bottomOffsetRef = useRef(bottomOffset);
  bottomOffsetRef.current = bottomOffset;

  const stopScrubAdvance = useCallback(() => {
    const state = scrubAdvanceRef.current;
    state.dir = 0;
    if (state.raf !== null) {
      cancelAnimationFrame(state.raf);
      state.raf = null;
    }
  }, []);

  useEffect(() => {
    setRailHovered(false);
    setFilterFocused(false);
    setFilteredPreviewOpen(false);
    hoveringRef.current = false;
    setActiveId(null);
    setVisibleRange(null);
    setPendingId(null);
    setHoveredId(null);
    setScrubId(null);
    scrubRef.current = null;
    scrubBandRef.current = null;
    setScrubBandStart(null);
    anchorStartRef.current = null;
    setAwake(true);
  }, [resetKey]);

  useEffect(() => {
    if (!mixed) {
      setFilterFocused(false);
    }
  }, [mixed]);

  const wake = useCallback(() => {
    setAwake((cur) => (cur ? cur : true));
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
    }
    const scheduleHide = () => {
      idleTimerRef.current = window.setTimeout(() => {
        idleTimerRef.current = null;
        if (hoveringRef.current) {
          scheduleHide();
          return;
        }
        setAwake(false);
      }, NAV_RAIL_IDLE_HIDE_MS);
    };
    scheduleHide();
  }, []);

  const measure = useCallback(() => {
    rafRef.current = null;
    const root = scrollRef.current;
    if (!root) return;
    const containerRect = root.getBoundingClientRect();
    containerLeftRef.current = containerRect.left;
    const liveContentMaxWidth = getContentMaxWidthRef.current?.() || contentMaxWidthRef.current;
    const roomOk = hasNavRailRoom(containerRect.width, liveContentMaxWidth);
    setHasRoom(roomOk);
    const avail = Math.max(
      0,
      containerRect.height - bottomOffsetRef.current - RAIL_TOP_PX - RAIL_BOTTOM_EXTRA_PX,
    );
    setAvailHeight(avail);
    const ids = measureIdsRef.current.ids;
    if (ids.length < NAV_RAIL_MIN_ENTRIES || !roomOk || avail < NAV_RAIL_MIN_AVAIL_HEIGHT_PX) {
      setActiveId((cur) => (cur === null ? cur : null));
      setVisibleRange((cur) => (cur === null ? cur : null));
      return;
    }
    const topCache = new Map<number, number | null>();
    const topAt = (i: number): number | null => {
      const cached = topCache.get(i);
      if (cached !== undefined) return cached;
      const el = root.querySelector(
        `[data-message-client-id="${CSS.escape(ids[i])}"]`,
      ) as HTMLElement | null;
      const top = el ? el.getBoundingClientRect().top : null;
      topCache.set(i, top);
      return top;
    };
    const next = pickActiveNavId(ids, containerRect.top + NAV_RAIL_ACTIVE_FUDGE_PX, topAt);
    setActiveId((cur) => (cur === next ? cur : next));
    const range = pickVisibleNavRange(
      ids,
      containerRect.top + NAV_RAIL_ACTIVE_FUDGE_PX,
      containerRect.bottom - NAV_RAIL_RANGE_BOTTOM_EDGE_PX,
      topAt,
    );
    const nextRange = range ? { startId: ids[range.startIndex], endId: ids[range.endIndex] } : null;
    setVisibleRange((cur) =>
      cur?.startId === nextRange?.startId && cur?.endId === nextRange?.endId ? cur : nextRange,
    );
  }, [scrollRef]);

  const scheduleMeasure = useCallback(() => {
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(measure);
    }
  }, [measure]);

  const dropPending = useCallback(() => {
    setPendingId((cur) => (cur === null ? cur : null));
  }, []);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const onScroll = () => {
      wake();
      scheduleMeasure();
    };
    const onMouseMove = (e: MouseEvent) => {
      if (e.clientX - containerLeftRef.current <= WAKE_GUTTER_PX) {
        wake();
      }
    };
    root.addEventListener('scroll', onScroll, { passive: true });
    root.addEventListener('mousemove', onMouseMove, { passive: true });
    root.addEventListener('wheel', dropPending, { passive: true });
    root.addEventListener('touchstart', dropPending, { passive: true });
    const ro = new ResizeObserver(() => scheduleMeasure());
    ro.observe(root);
    scheduleMeasure();
    return () => {
      root.removeEventListener('scroll', onScroll);
      root.removeEventListener('mousemove', onMouseMove);
      root.removeEventListener('wheel', dropPending);
      root.removeEventListener('touchstart', dropPending);
      ro.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [scrollRef, scheduleMeasure, dropPending, wake]);

  useNavigationKeyListener(dropPending);

  useEffect(() => {
    scheduleMeasure();
  }, [entries, bottomOffset, contentMaxWidth, getContentMaxWidth, scheduleMeasure]);

  useEffect(() => {
    wake();
  }, [wake, resetKey]);

  useEffect(() => {
    if (pendingId !== null && pendingId === activeId) {
      setPendingId(null);
    }
  }, [pendingId, activeId]);

  const eligible =
    entries.length >= NAV_RAIL_MIN_ENTRIES &&
    hasRoom &&
    availHeight >= NAV_RAIL_MIN_AVAIL_HEIGHT_PX + (mixed ? FILTER_SLOT_PX : 0);
  const displayActiveId = pendingId ?? activeId;
  const foundIndex =
    displayActiveId === null ? null : entries.findIndex((entry) => entry.id === displayActiveId);
  const activeIndex = foundIndex !== null && foundIndex >= 0 ? foundIndex : null;
  const plan = planNavRailWindow({
    entryCount: entries.length,
    availableHeightPx: availHeight - (mixed ? FILTER_SLOT_PX : 0),
    activeIndex,
    anchorStart: anchorStartRef.current,
    frozenStart: scrubBandStart,
  });
  const earlierCount = useMemo(() => {
    if (!filtered) return plan.hiddenBefore;
    let count = 0;
    for (let i = 0; i < plan.hiddenBefore; i++) {
      if (entries[i].isOwn) count++;
    }
    return count;
  }, [entries, filtered, plan.hiddenBefore]);
  if (scrubBandStart === null) anchorStartRef.current = plan.startIndex;
  const railCoversNav = eligible;
  useEffect(() => {
    onNavCoverageChange?.(railCoversNav);
  }, [railCoversNav, onNavCoverageChange]);
  useEffect(() => {
    return () => {
      onNavCoverageChange?.(false);
    };
  }, [onNavCoverageChange]);

  useEffect(() => {
    return () => {
      if (pendingTimerRef.current !== null) {
        window.clearTimeout(pendingTimerRef.current);
      }
      if (idleTimerRef.current !== null) {
        window.clearTimeout(idleTimerRef.current);
      }
      detachScrubEndRef.current?.();
      stopScrubAdvance();
    };
  }, [stopScrubAdvance]);

  const handleTickClick = useCallback(
    (clientId: string) => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false;
        return;
      }
      setPendingId(clientId);
      if (pendingTimerRef.current !== null) {
        window.clearTimeout(pendingTimerRef.current);
      }
      pendingTimerRef.current = window.setTimeout(() => {
        pendingTimerRef.current = null;
        setPendingId(null);
      }, PENDING_SAFETY_MS);
      onJump(clientId);
    },
    [onJump],
  );

  const findScrubHit = useCallback(
    (clientY: number): { index: number; top: number; bottom: number } | null => {
      const rail = railRef.current;
      if (!rail) return null;
      let nearest: { index: number; distance: number } | null = null;
      let top = Number.POSITIVE_INFINITY;
      let bottom = Number.NEGATIVE_INFINITY;
      for (const button of rail.querySelectorAll<HTMLButtonElement>('[data-message-nav-index]')) {
        const index = Number(button.dataset.messageNavIndex);
        if (!Number.isInteger(index)) continue;
        const rect = button.getBoundingClientRect();
        top = Math.min(top, rect.top);
        bottom = Math.max(bottom, rect.bottom);
        const distance = Math.abs(clientY - (rect.top + rect.height / 2));
        if (nearest === null || distance < nearest.distance) nearest = { index, distance };
      }
      return nearest === null ? null : { index: nearest.index, top, bottom };
    },
    [],
  );

  const resolveTargetIndex = useCallback((index: number) =>
    filtered ? nearestOwnNavIndex(entries, index) : index, [entries, filtered]);

  const jumpToScrubIndex = useCallback(
    (index: number) => {
      const targetIndex = resolveTargetIndex(index);
      const entry = entries[targetIndex];
      if (!entry) return;
      setScrubId(entry.id);
      const scrub = scrubRef.current;
      if (scrub?.lastJumpedIndex === targetIndex) return;
      if (scrub) scrub.lastJumpedIndex = targetIndex;
      setPendingId(entry.id);
      if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = window.setTimeout(() => {
        pendingTimerRef.current = null;
        setPendingId(null);
      }, PENDING_SAFETY_MS);
      onJump(entry.id);
    },
    [entries, onJump, resolveTargetIndex],
  );

  const setScrubBand = useCallback((value: number | null) => {
    scrubBandRef.current = value;
    setScrubBandStart(value);
  }, []);

  const stepScrubRef = useRef<(dir: number) => boolean>(() => false);
  stepScrubRef.current = (dir) => {
    const current = scrubBandRef.current;
    if (current === null) return false;
    const step = stepNavRailWindow({
      start: current,
      dir,
      entryCount: entries.length,
      capacity: plan.capacity,
    });
    if (step === null) return false;
    setScrubBand(step.start);
    jumpToScrubIndex(step.targetIndex);
    return true;
  };

  const driveScrubAdvance = useCallback(
    (dir: number) => {
      const state = scrubAdvanceRef.current;
      state.dir = dir;
      if (dir === 0 || scrubBandRef.current === null) {
        stopScrubAdvance();
        return;
      }
      if (state.raf !== null) return;
      const tick = (now: number) => {
        const live = scrubAdvanceRef.current;
        live.raf = null;
        if (live.dir === 0 || scrubBandRef.current === null) return;
        if (now - live.lastStepAt >= SCRUB_ADVANCE_INTERVAL_MS) {
          live.lastStepAt = now;
          if (!stepScrubRef.current(live.dir)) {
            live.dir = 0;
            return;
          }
        }
        live.raf = requestAnimationFrame(tick);
      };
      state.raf = requestAnimationFrame(tick);
    },
    [stopScrubAdvance],
  );

  const scrubEdgeDir = useCallback(
    (clientX: number, clientY: number, top: number, bottom: number): -1 | 0 | 1 => {
      const rect = railRef.current?.getBoundingClientRect();
      return pickScrubEdgeDirection({
        clientX,
        clientY,
        railLeft: rect?.left ?? clientX,
        railRight: rect?.right ?? clientX,
        bandTop: top,
        bandBottom: bottom,
        startIndex: scrubBandRef.current ?? plan.startIndex,
        slotCount: plan.slotCount,
        entryCount: entries.length,
      });
    },
    [entries.length, plan.slotCount, plan.startIndex],
  );

  const endScrub = useCallback(
    (suppressFollowUpClick: boolean) => {
      const scrub = scrubRef.current;
      if (!scrub) return;
      detachScrubEndRef.current?.();
      if (scrub.button.hasPointerCapture?.(scrub.pointerId)) {
        scrub.button.releasePointerCapture?.(scrub.pointerId);
      }
      suppressClickRef.current = suppressFollowUpClick && scrub.moved;
      scrubRef.current = null;
      setScrubId(null);
      stopScrubAdvance();
      setScrubBand(null);
    },
    [setScrubBand, stopScrubAdvance],
  );
  const endScrubRef = useRef(endScrub);
  endScrubRef.current = endScrub;

  const handleTickPointerDown = useCallback(
    (index: number, event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      suppressClickRef.current = false;
      const button = event.currentTarget;
      scrubRef.current = {
        pointerId: event.pointerId,
        startY: event.clientY,
        moved: false,
        lastJumpedIndex: null,
        button,
      };
      setScrubId(entries[resolveTargetIndex(index)]?.id ?? null);
      stopScrubAdvance();
      setScrubBand(plan.startIndex);
      wake();
      button.setPointerCapture?.(event.pointerId);
      const pointerId = event.pointerId;
      const onEnd = (endEvent: PointerEvent) => {
        if (endEvent.pointerId !== pointerId) return;
        detachScrubEndRef.current?.();
        endScrubRef.current(false);
      };
      const onCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) return;
        detachScrubEndRef.current?.();
        endScrubRef.current(true);
      };
      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        scrubMoveRef.current(moveEvent.clientX, moveEvent.clientY, pointerId);
      };
      const detach = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onCancel);
      };
      detachScrubEndRef.current?.();
      detachScrubEndRef.current = detach;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onCancel);
    },
    [entries, plan.startIndex, resolveTargetIndex, setScrubBand, stopScrubAdvance, wake],
  );

  const handleScrubPointerMove = useCallback(
    (clientX: number, clientY: number, pointerId: number) => {
      const scrub = scrubRef.current;
      if (!scrub || scrub.pointerId !== pointerId) return;
      if (!scrub.moved && Math.abs(clientY - scrub.startY) < 3) return;
      scrub.moved = true;
      const hit = findScrubHit(clientY);
      if (!hit) return;
      jumpToScrubIndex(hit.index);
      driveScrubAdvance(scrubEdgeDir(clientX, clientY, hit.top, hit.bottom));
    },
    [driveScrubAdvance, findScrubHit, jumpToScrubIndex, scrubEdgeDir],
  );
  const scrubMoveRef = useRef(handleScrubPointerMove);
  scrubMoveRef.current = handleScrubPointerMove;

  const finishScrub = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, suppressFollowUpClick: boolean) => {
      const scrub = scrubRef.current;
      if (!scrub || scrub.pointerId !== event.pointerId) return;
      endScrub(suppressFollowUpClick);
    },
    [endScrub],
  );

  const handleTickMouseEnter = useCallback(() => {
    hoveringRef.current = true;
    wake();
  }, [wake]);
  const handleTickMouseLeave = useCallback(() => {
    hoveringRef.current = false;
  }, []);

  const handleRailWheel = useCallback(
    (e: ReactWheelEvent<HTMLElement>) => {
      const root = scrollRef.current;
      if (!root) return;
      root.dispatchEvent(new WheelEvent('wheel', { deltaX: e.deltaX, deltaY: e.deltaY }));
      forwardNavRailWheel(root, e);
    },
    [scrollRef],
  );

  const interactionId = scrubId ?? hoveredId;
  const rawInteractionIndex = interactionId === null ? -1 : entries.findIndex(e => e.id === interactionId);
  const interactionIndex = rawInteractionIndex < 0 ? -1 : resolveTargetIndex(rawInteractionIndex);
  const hasFilteredPreview = filtered && eligible && interactionIndex >= 0;
  useEffect(() => {
    if (!hasFilteredPreview) {
      setFilteredPreviewOpen(false);
      return;
    }
    const timer = window.setTimeout(() => setFilteredPreviewOpen(true), 150);
    return () => window.clearTimeout(timer);
  }, [hasFilteredPreview]);

  if (!eligible) return null;

  const shown = entries.slice(plan.startIndex, plan.startIndex + plan.slotCount);
  let rangeStartIdx = -1;
  let rangeEndIdx = -1;
  if (visibleRange) {
    for (let i = 0; i < entries.length; i++) {
      if (entries[i].id === visibleRange.startId) rangeStartIdx = i;
      if (entries[i].id === visibleRange.endId) {
        rangeEndIdx = i;
        if (rangeStartIdx >= 0) break;
      }
    }
  }
  const readingIndex = filtered && activeIndex !== null
    ? previousOwnNavIndex(entries, activeIndex)
    : activeIndex;
  if (filtered && visibleRange) {
    rangeStartIdx = previousOwnNavIndex(entries, rangeStartIdx);
    rangeEndIdx = previousOwnNavIndex(entries, rangeEndIdx);
  }
  const firstOwnIndex = filtered ? entries.findIndex(e => e.isOwn) : -1;
  const highlightedIndex = filtered && readingIndex === -1 ? firstOwnIndex : readingIndex;
  const previewIndex = Math.max(plan.startIndex, Math.min(interactionIndex, plan.startIndex + plan.slotCount - 1));
  const filterLabel = t(filtered ? 'chat.messageNavRail.showAll' : 'chat.messageNavRail.onlyMine');
  const previewForEntry = (entry: NavRailEntry) => entry.preview || (entry.attachmentsOnly
    ? t('chat.messageNavRail.attachmentOnly', { count: entry.attachmentsOnly }) : '');

  const tickEvents = 'pointer-events-auto';
  const earlierMarker = (
    <div
      className={cn('flex items-center justify-center', tickEvents)}
      style={{ height: plan.pitchPx }}
      onMouseEnter={handleTickMouseEnter}
      onMouseLeave={mixed ? undefined : handleTickMouseLeave}
    >
      <span
        aria-hidden="true"
        className="text-10 leading-none text-[var(--text-tertiary)]"
        style={{ opacity: earlierCount === 0 ? NAV_RAIL_IDLE_OPACITY : undefined }}
      >
        ⋯
      </span>
    </div>
  );

  return (
    <nav
      ref={railRef}
      aria-label={t('chat.messageNavRail.aria')}
      className={cn(
        'pointer-events-none absolute inset-y-0 left-2 z-page-overlay flex w-6 flex-col items-stretch justify-center',
        'transition-opacity duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
      )}
      style={{ paddingTop: RAIL_TOP_PX, paddingBottom: bottomOffset + RAIL_BOTTOM_EXTRA_PX, opacity: awake || filterFocused ? 1 : NAV_RAIL_IDLE_OPACITY }}
      onWheel={handleRailWheel}
    >
      <Tooltip.Provider delayDuration={150} skipDelayDuration={700}>
        <div
          className={cn('relative flex flex-col items-stretch', mixed && 'pointer-events-auto')}
          onMouseEnter={() => {
            setRailHovered(true);
            handleTickMouseEnter();
          }}
          onMouseMove={event => {
            if (mixed) setRailHovered(true);
            if (!filtered) return;
            const target = event.target instanceof Element
              ? event.target.closest<HTMLElement>('[data-message-nav-index]') : null;
            setHoveredId(target ? entries[Number(target.dataset.messageNavIndex)]?.id ?? null : null);
          }}
          onMouseLeave={() => {
            setRailHovered(false);
            setHoveredId(null);
            handleTickMouseLeave();
          }}
        >
          {mixed && (
            <div className="relative shrink-0" style={{ height: FILTER_SLOT_PX }}>
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <button
                    type="button"
                    aria-label={filterLabel}
                    aria-pressed={filtered}
                    onClick={() => {
                      setOnlyOwn(!onlyOwn);
                      setHoveredId(null);
                    }}
                    onPointerDown={() => setFilterFocused(false)}
                    onFocus={event => { setFilterFocused(event.currentTarget.matches(':focus-visible')); wake(); }}
                    onBlur={() => setFilterFocused(false)}
                    className={cn(
                      'group/filter absolute -left-2 top-0 grid size-[22px] place-items-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                      'transition-opacity duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] hover:text-[var(--text-primary)]',
                      filtered || railHovered || filterFocused ? 'opacity-100' : 'pointer-events-none opacity-0',
                      filtered ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]',
                    )}
                  >
                    <svg aria-hidden="true" width="9" height="8" viewBox="0 0 9 8" fill="none"
                      className="opacity-[var(--nav-filter-opacity)] group-hover/filter:opacity-100"
                      style={{ '--nav-filter-opacity': filtered || filterFocused ? 1 : NAV_RAIL_TICK_OPACITY } as CSSProperties}>
                      <path d="M.625 1.25h7.75M2.125 4h4.75M3.625 6.75h1.75" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
                    </svg>
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Content side="right">{filterLabel}</Tooltip.Content>
              </Tooltip.Root>
            </div>
          )}
          {plan.hiddenBefore > 0 && (earlierCount === 0 ? earlierMarker : (
            <Tooltip.Root>
              <Tooltip.Trigger asChild>{earlierMarker}</Tooltip.Trigger>
              <Tooltip.Content side="right">
                {t(filtered ? 'chat.messageNavRail.hiddenEarlierOwn' : 'chat.messageNavRail.hiddenEarlier', { count: earlierCount })}
              </Tooltip.Content>
            </Tooltip.Root>
          ))}
          {shown.map((entry, i) => {
            const preview = previewForEntry(entry);
            const fullIdx = plan.startIndex + i;
            const dimmed = filtered && !entry.isOwn;
            const isActive = !dimmed && fullIdx === highlightedIndex;
            const interactionDistance =
              dimmed || interactionIndex < 0 ? null : Math.abs(fullIdx - interactionIndex);
            const inView = !dimmed && (filtered || rangeStartIdx >= 0)
              && fullIdx >= Math.max(0, rangeStartIdx) && fullIdx <= rangeEndIdx;
            const tickWidthClass = planNavRailTickWidth({
              distance: interactionDistance,
              isActive,
              inView,
            });
            const tickOpacity = dimmed ? NAV_RAIL_TICK_OPACITY * NAV_RAIL_IDLE_OPACITY
              : interactionDistance === 0 ? 1
              : interactionDistance !== null ? NAV_RAIL_TICK_OPACITY
              : isActive ? 0.9 : NAV_RAIL_TICK_OPACITY;
            const markerProgress = planNavRailTickProgress(interactionDistance);
            const descriptionId = filtered && !dimmed && entry.answerExcerpt
              ? `${previewDescriptionPrefix}-answer-${fullIdx}` : undefined;
            const tick = (
              <button
                type="button"
                aria-label={t('chat.messageNavRail.jumpAria', {
                  index: plan.startIndex + i + 1,
                  preview: entry.isAnswer
                    ? `${t('chat.messageNavRail.answeredQuestion')} · ${preview.slice(0, NAV_RAIL_PROMPT_MAX_CHARS)}`
                    : preview.slice(0, NAV_RAIL_PROMPT_MAX_CHARS),
                })}
                aria-describedby={descriptionId}
                tabIndex={dimmed ? -1 : undefined}
                aria-hidden={dimmed || undefined}
                aria-current={isActive ? 'true' : undefined}
                data-message-nav-index={fullIdx}
                onClick={() => {
                  const target = entries[resolveTargetIndex(fullIdx)];
                  if (target) handleTickClick(target.id);
                }}
                onMouseLeave={() => {
                  if (!mixed) handleTickMouseLeave();
                  if (!filtered) setHoveredId((current) => (current === entry.id ? null : current));
                }}
                onFocus={() => { if (filtered && !dimmed) setHoveredId(entry.id); }}
                onBlur={() => { if (filtered) setHoveredId(null); }}
                onPointerEnter={() => {
                  setHoveredId(entry.id);
                  handleTickMouseEnter();
                }}
                onPointerDown={(event) => handleTickPointerDown(fullIdx, event)}
                onPointerUp={(event) => finishScrub(event, true)}
                onPointerCancel={(event) => finishScrub(event, false)}
                onLostPointerCapture={(event) => finishScrub(event, false)}
                onMouseEnter={() => {
                  setHoveredId(entry.id);
                  handleTickMouseEnter();
                }}
                className={cn(
                  'group flex w-full items-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  tickEvents,
                )}
                style={{ height: plan.pitchPx }}
              >
                <span
                  className={cn(
                    'h-[2px] w-[26px] origin-left rounded-full',
                    'transition-[transform,background-color] duration-[var(--motion-base)]',
                    'ease-[var(--motion-ease-move)]',
                    tickWidthClass,
                    interactionDistance === 0 ||
                      (interactionDistance === null && (isActive || inView))
                      ? 'bg-[var(--text-primary)]'
                      : 'bg-[var(--text-secondary)]',
                    !filtered && 'group-hover:bg-[var(--text-primary)]',
                  )}
                  style={{
                    transform: `scaleX(${0.2308 + 0.7692 * markerProgress})`,
                    opacity: tickOpacity,
                  }}
                />
                {descriptionId && <span id={descriptionId} hidden>{entry.answerExcerpt}</span>}
              </button>
            );
            return filtered ? <Fragment key={entry.id}>{tick}</Fragment> : (
              <Tooltip.Root key={entry.id}>
                <Tooltip.Trigger asChild>{tick}</Tooltip.Trigger>
                <NavRailPreview entry={entry} preview={preview} sessionId={sessionId} viewerAccountId={viewerAccountId} remoteDeviceId={remoteDeviceId} />
              </Tooltip.Root>
            );
          })}
          {filtered && (
            <Tooltip.Root open={filteredPreviewOpen && hasFilteredPreview}
              onOpenChange={open => { if (!open) { setHoveredId(null); setFilteredPreviewOpen(false); } }}>
              <Tooltip.Trigger asChild>
                <span aria-hidden="true" className="pointer-events-none absolute left-0 w-full"
                  style={{ top: FILTER_SLOT_PX + (previewIndex - plan.startIndex + (plan.hiddenBefore ? 1 : 0)) * plan.pitchPx, height: plan.pitchPx }} />
              </Tooltip.Trigger>
              {hasFilteredPreview && <NavRailPreview entry={entries[interactionIndex]} preview={previewForEntry(entries[interactionIndex])} sessionId={sessionId} viewerAccountId={viewerAccountId} remoteDeviceId={remoteDeviceId} preserveDuringScrub />}
            </Tooltip.Root>
          )}
        </div>
      </Tooltip.Provider>
    </nav>
  );
});
