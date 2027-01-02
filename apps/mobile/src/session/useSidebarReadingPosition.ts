import { useSyncLayout, type LegendListState } from '@legendapp/list/react-native';
import { createContext, createElement, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { LayoutChangeEvent } from 'react-native';
import { MAX_FONT_SIZE_MULTIPLIER } from '@/components/AppText';
import { useWindowFontScale } from '@/platform/windowDimension';
import { useReadingMultiplier } from '@/theme/ReadingScaleContext';
import { lineHeight, typeScale } from '@/theme/tokens';
import { MOBILE_ANCHOR_VERIFY_TOLERANCE, MOBILE_MVCP_SETTLE_QUIET_MS } from './messageScroll';
import { useSettledPaneEdge } from './sessionPaneMotion';
import { estimatedInside, estimatedRow, textThroughRow, type TextRunBlock } from './sidebarTextPrefix';

type Measurable = { getBoundingClientRect?(): { top: number; width: number; height: number } };

export type ReadingHold = 'line' | 'end' | null;

interface ReadingViewport {
  hold: ReadingHold;
  state: LegendListState;
  trailingGap?: number;
  top: number;
  topInset: number;
  bottomInset: number;
  shift: ((delta: number, offset: number) => void) | null;
}

export type TextRunProbe = {
  measure(prefix: readonly TextRunBlock[], from: number, to: number, done: (before: number, after: number) => void): void;
};
export type MeasureTextRun = (key: string, blocks: readonly TextRunBlock[], event: LayoutChangeEvent, probe: TextRunProbe) => void;
type TextRun = { node: LayoutChangeEvent['currentTarget']; blocks: readonly TextRunBlock[]; probe: TextRunProbe };
type TextRuns = Map<string, TextRun>;
type ReplyLayouts = Map<string, TextRuns>;
const SIDEBAR_MEASUREMENT_TIMEOUT_MS = 2000;
const PROBE_ATTEMPTS = 4;
const PANE_LAYOUT_PASSES = 3;
export const SidebarReplyLayouts = createContext<{ replies: ReplyLayouts; restore(): void } | null>(null);

export function useSidebarTextRuns(messageKey: string | undefined) {
  const registry = useContext(SidebarReplyLayouts);
  const runs = useMemo<TextRuns | null>(() => registry && messageKey ? new Map() : null, [registry, messageKey]);
  useLayoutEffect(() => {
    if (!registry || !messageKey || !runs) return;
    registry.replies.set(messageKey, runs);
    return () => { registry.replies.delete(messageKey); };
  }, [messageKey, registry, runs]);
  return useMemo<MeasureTextRun | null>(() => registry && runs ? (key, blocks, event, probe) => {
    runs.set(key, { node: event.currentTarget, blocks, probe });
    registry.restore();
  } : null, [registry, runs]);
}

export function rectOf(node: unknown) {
  const rect = (node as Measurable | null | undefined)?.getBoundingClientRect?.();
  return rect && rect.height > 0 ? rect : null;
}

type RowKey = (item: any, index: number) => string;

function capture(view: ReadingViewport, offsetY: number, replies: ReplyLayouts, replyKey: (item: unknown) => string | null, rowKey: RowKey) {
  const { state, top, topInset, bottomInset } = view;
  const height = state.scrollLength - topInset - bottomInset;
  if (height <= 0 || state.start < 0) return null;
  const y = offsetY + topInset + height / 2 - top;
  let first = state.start;
  while (first > 0 && (state.positionAtIndex(first) ?? y) > y) first--;
  for (let index = first; index < state.data.length; index++) {
    const position = state.positionAtIndex(index);
    const size = state.sizeAtIndex(index);
    if (position == null || !size) return null;
    if (position + size <= y) continue;
    const item = state.data[index];
    if (state.positionByKey(rowKey(item, index)) !== position) return null;
    const key = replyKey(item);
    const localY = y - position;
    const anchor = { index, item, key, size, tall: key !== null && size >= height, localY, offsetY, unreported: offsetY - state.scroll, origin: offsetY - position - top };
    const row = rectOf(state.elementAtIndex(index));
    let above: { run: TextRun; width: number; height: number; inside: number } | null = null;
    for (const run of (key !== null && row && replies.get(key)?.values()) || []) {
      const rect = rectOf(run.node);
      if (!rect) continue;
      const inside = localY - (rect.top - row!.top);
      if (inside >= 0 && (!above || inside < above.inside)) above = { run, width: rect.width, height: rect.height, inside };
    }
    return { ...anchor, text: above };
  }
  return null;
}

type EndPosition = { generation: number; offsetY: number; listScroll: number; length: number };

function keepEnd({ state, trailingGap = 0, shift }: ReadingViewport, { offsetY, listScroll, length }: EndPosition) {
  const endOf = (contentLength: number) => Math.max(0, contentLength - trailingGap - state.scrollLength);
  const end = endOf(state.contentLength);
  const grown = Math.max(0, end - endOf(length));
  const movedByList = state.scroll - listScroll;
  const target = Math.min(end, offsetY + grown);
  shift?.(grown - movedByList, target);
  return target;
}

export function SidebarRowLayout() {
  return useSettledPaneEdge() === undefined ? null : createElement(SettledRowLayout);
}

export function SidebarReadingHold({ settle }: { settle(): void }) {
  const edge = useSettledPaneEdge();
  const [laidOut, setLaidOut] = useState({ edge, passes: PANE_LAYOUT_PASSES });
  useLayoutEffect(() => {
    const passes = laidOut.edge === edge ? laidOut.passes : 0;
    if (passes === PANE_LAYOUT_PASSES) settle();
    else setLaidOut({ edge, passes: passes + 1 });
  }, [edge, laidOut, settle]);
  return null;
}

function SettledRowLayout() {
  const edge = useSettledPaneEdge();
  const syncLayout = useSyncLayout();
  const measured = useRef(edge);
  useLayoutEffect(() => {
    if (measured.current === edge) return;
    measured.current = edge;
    syncLayout();
  }, [edge, syncLayout]);
  return null;
}

export function useSidebarReadingPosition(input: {
  paneEdge?: number;
  viewportKey: string;
  width: number;
  generation: RefObject<number>;
  replyKey(item: unknown): string | null;
  replyText(item: unknown): string;
  rowKey: RowKey;
  read(): ReadingViewport | null | undefined;
  scroll(offset: number, animated: boolean): void;
}) {
  const em = typeScale.bodyLarge * useReadingMultiplier() * Math.min(useWindowFontScale(), MAX_FONT_SIZE_MULTIPLIER);
  const line = em * lineHeight.bodyLarge / typeScale.bodyLarge;
  const current = useRef(input);
  current.current = input;
  const replies = useMemo<ReplyLayouts>(() => new Map(), [input.viewportKey]);
  const pending = useRef<{
    anchor: NonNullable<ReturnType<typeof capture>>;
    generation: number;
    expires: number;
    target?: number;
    insideText?: number;
    insideRow?: number;
    scaleUntil?: number;
    moved?: boolean;
  } | null>(null);
  const pendingEnd = useRef<EndPosition | null>(null);
  const landed = useRef<{ generation: number; offsetY: number; listScroll: number } | null>(null);
  const offsetOf = useCallback((state: LegendListState, generation: number) => {
    const last = landed.current;
    return last?.generation === generation && last.listScroll === state.scroll ? last.offsetY : state.scroll;
  }, []);
  const frame = useRef<number | null>(null);
  const resizes = useRef(new Set<() => void>());
  const correct = useCallback((immediate: boolean) => {
    const request = pending.current;
    if (!request) return;
    const { generation, replyKey, replyText, read, scroll } = current.current;
    const view = read();
    if (request.generation !== generation.current || Date.now() > request.expires || view?.hold !== 'line') {
      pending.current = null;
      return;
    }
    const { state, top } = view;
    const { index, item, key, size, tall, localY, offsetY, unreported, origin, text } = request.anchor;
    if (index >= state.data.length || (key === null ? state.data[index] !== item : replyKey(state.data[index]) !== key)) {
      pending.current = null;
      return;
    }
    const position = state.positionAtIndex(index);
    const nextSize = state.sizeAtIndex(index);
    if (position == null || !nextSize) return;
    let nextY = request.insideRow ?? localY;
    const row = text && rectOf(state.elementAtIndex(index));
    const rect = text && rectOf(text.run.node);
    if (text && row && rect) {
      const { inside, height, width, run } = text;
      const rewrapped = Math.abs(rect.width - width) > 1;
      let insideNext = inside >= height ? rect.height + inside - height : rewrapped ? request.insideText : inside;
      if (insideNext === undefined) {
        if (!immediate) return;
        const ems = width / em;
        insideNext = request.insideText = estimatedInside(run.blocks, inside, { height, ems }, { height: rect.height, ems: rect.width / em });
        const locate = (textRow: number, attempts: number, nearest = { rowsAway: Infinity, shift: 0 }) => run.probe.measure(
          textThroughRow(run.blocks, textRow, ems), width, rect.width, (before, after) => {
            if (pending.current !== request) return;
            const rowsAway = Math.round((inside - before) / line + 0.5);
            const closer = Math.abs(rowsAway) < Math.abs(nearest.rowsAway);
            const best = closer ? { rowsAway, shift: after - before } : nearest;
            if (closer && rowsAway !== 0 && attempts > 1) return locate(textRow + rowsAway, attempts - 1, best);
            const measured = inside + best.shift;
            if (Math.abs(measured - request.insideText!) <= line) return;
            request.insideText = measured;
            correct(false);
          });
        locate(estimatedRow(run.blocks, inside / height, ems), PROBE_ATTEMPTS);
      }
      nextY = rect.top - row.top + insideNext;
    } else if (immediate || (!text && tall && nextSize !== size && replyText(state.data[index]) === replyText(item)
      && Date.now() <= (request.scaleUntil ??= Date.now() + MOBILE_MVCP_SETTLE_QUIET_MS))) {
      nextY = localY <= 0 ? localY : nextSize * localY / size;
    } else if (!view.shift || (text && request.insideRow === undefined)) return;
    if (!immediate && !view.shift) request.expires = Math.min(request.expires, Date.now() + MOBILE_MVCP_SETTLE_QUIET_MS);
    const max = state.contentLength - state.scrollLength;
    const target = Math.max(0, Math.min(max, position + top + origin + nextY - localY));
    if (!Number.isFinite(target)) return;
    if (immediate && (!view.shift || request.target !== undefined)) return;
    request.insideRow = nextY;
    if (immediate) {
      const nativeClamp = Math.max(0, offsetY - Math.max(0, max));
      request.target = target;
      landed.current = { generation: request.generation, offsetY: target, listScroll: state.scroll };
      view.shift!(target - state.scroll - unreported + nativeClamp, target);
      return;
    }
    const from = offsetOf(state, request.generation);
    const moved = view.shift && request.moved;
    request.moved = false;
    if (Math.abs(target - from) <= MOBILE_ANCHOR_VERIFY_TOLERANCE
      || (!moved && request.target !== undefined && Math.abs(target - request.target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE)) return;
    request.target = target;
    if (view.shift) {
      landed.current = { generation: request.generation, offsetY: target, listScroll: state.scroll };
      view.shift(target - from, target);
      return;
    }
    landed.current = null;
    scroll(target, false);
    request.generation = generation.current;
  }, [em, line, offsetOf]);
  const trackResize = useCallback(() => {
    const request = pending.current;
    const before = current.current.read()?.state;
    const generation = current.current.generation.current;
    if (!request || !before || request.generation !== generation || Date.now() > request.expires) return;
    const last = landed.current;
    const offsetY = offsetOf(before, generation);
    const settle = () => {
      if (!resizes.current.delete(settle)) return;
      const after = current.current.read()?.state;
      if (!after || pending.current !== request || landed.current !== last || generation !== current.current.generation.current) return;
      const end = Math.max(0, after.contentLength - after.scrollLength);
      const reported = Math.abs(after.scroll - offsetY) <= MOBILE_ANCHOR_VERIFY_TOLERANCE;
      const movedByList = reported ? 0 : after.scroll - before.scroll;
      const adjusted = Math.max(0, Math.min(end, Math.min(offsetY, end) + movedByList));
      if (Math.abs(adjusted - offsetY) > MOBILE_ANCHOR_VERIFY_TOLERANCE) request.moved = true;
      landed.current = { generation, offsetY: adjusted, listScroll: after.scroll };
    };
    resizes.current.add(settle);
    queueMicrotask(settle);
  }, [offsetOf]);
  const restore = useCallback(() => {
    if (!pending.current) return;
    trackResize();
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      correct(false);
    });
  }, [correct, trackResize]);

  const { paneEdge, viewportKey, width } = input;
  useLayoutEffect(() => {
    restore();
    return () => {
      const next = current.current;
      const uncorrected = frame.current !== null;
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      pendingEnd.current = null;
      if (viewportKey !== next.viewportKey) landed.current = null;
      const reflowed = paneEdge !== undefined && next.paneEdge !== undefined && next.paneEdge !== paneEdge
        && viewportKey === next.viewportKey && width !== next.width;
      const view = reflowed ? next.read() : null;
      if (uncorrected && view?.shift) {
        resizes.current.forEach(run => run());
        correct(false);
      }
      pending.current = null;
      if (!view) return;
      const generation = next.generation.current;
      const listScroll = view.state.scroll;
      const offsetY = offsetOf(view.state, generation);
      if (view.hold === 'end') {
        pendingEnd.current = { generation, offsetY, listScroll, length: view.state.contentLength };
        return;
      }
      const anchor = capture(view, offsetY, replies, next.replyKey, next.rowKey);
      if (anchor) pending.current = {
        anchor, generation, expires: Date.now() + SIDEBAR_MEASUREMENT_TIMEOUT_MS,
      };
    };
  }, [paneEdge, viewportKey, width, correct, restore, replies, offsetOf]);
  const registry = useMemo(() => ({ replies, restore }), [replies, restore]);
  const settle = useCallback(() => {
    const end = pendingEnd.current;
    pendingEnd.current = null;
    if (!end) return correct(true);
    const view = current.current.read();
    if (view?.hold !== 'end' || end.generation !== current.current.generation.current) return;
    landed.current = { generation: end.generation, offsetY: keepEnd(view, end), listScroll: view.state.scroll };
  }, [correct]);
  const release = useCallback(() => {
    pending.current = null;
    pendingEnd.current = null;
  }, []);
  return { restore, settle, release, registry: paneEdge === undefined ? null : registry };
}
