import type { LegendListState } from '@legendapp/list/react-native';
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import type { LayoutChangeEvent, LayoutRectangle } from 'react-native';
import { MOBILE_ANCHOR_VERIFY_TOLERANCE, MOBILE_MVCP_SETTLE_QUIET_MS, type MessageScrollMetrics } from './messageScroll';
import type { MobileMessageRenderItem } from './messageRenderModel';

interface ReadingViewport {
  state: LegendListState;
  metrics: MessageScrollMetrics;
  top: number;
  topInset: number;
  bottomInset: number;
}

type TextRuns = Map<string, LayoutRectangle & { node: LayoutChangeEvent['currentTarget'] }>;
type ReplyLayouts = Map<string, TextRuns>;
const SIDEBAR_MEASUREMENT_TIMEOUT_MS = 2000;
export const SidebarReplyLayouts = createContext<{ replies: ReplyLayouts; restore(): void } | null>(null);

export function useSidebarTextRuns(messageKey: string | undefined) {
  const registry = useContext(SidebarReplyLayouts);
  const runs = useMemo<TextRuns | null>(() => registry && messageKey ? new Map() : null, [registry, messageKey]);
  useLayoutEffect(() => {
    if (!registry || !messageKey || !runs) return;
    registry.replies.set(messageKey, runs);
    return () => { registry.replies.delete(messageKey); };
  }, [messageKey, registry, runs]);
  return registry && runs ? (key: string, event: LayoutChangeEvent) => {
    runs.set(key, { ...event.nativeEvent.layout, node: event.currentTarget });
    registry.restore();
  } : null;
}

function capture(view: ReadingViewport, replies: ReplyLayouts) {
  const { state, metrics, top, topInset, bottomInset } = view;
  const height = metrics.viewportHeight - topInset - bottomInset;
  if (height <= 0 || state.start < 0) return null;
  const screenY = topInset + height / 2;
  const y = metrics.offsetY + screenY - top;
  for (let index = state.start; index < state.data.length; index++) {
    const position = state.positionAtIndex(index);
    const size = state.sizeAtIndex(index);
    if (position == null || !size || position > y) return null;
    if (position + size <= y) continue;
    const item: MobileMessageRenderItem = state.data[index];
    if (item.type !== 'message' || item.message.kind !== 'assistant' || size < height) return null;
    const localY = y - position;
    const anchor = { index, key: item.key, size, fraction: localY / size, screenY };
    const runs = replies.get(item.message.key);
    if (runs) {
      for (const [key, run] of runs) {
        if (localY >= run.y && localY < run.y + run.height) {
          return { ...anchor, run: { key, before: run, fraction: (localY - run.y) / run.height } };
        }
      }
    }
    return { ...anchor, run: null };
  }
  return null;
}

export function useSidebarReadingPosition(input: {
  collapsed?: boolean;
  viewportKey: string;
  width: number;
  generation: RefObject<number>;
  read(): ReadingViewport | null | undefined;
  scroll(offset: number, animated: boolean): void;
}) {
  const current = useRef(input);
  current.current = input;
  const replies = useMemo<ReplyLayouts>(() => new Map(), [input.viewportKey]);
  const pending = useRef<{
    anchor: NonNullable<ReturnType<typeof capture>>;
    generation: number;
    expires: number;
    target?: number;
  } | null>(null);
  const frame = useRef<number | null>(null);
  const correct = useCallback((immediate: boolean) => {
    const request = pending.current;
    if (!request) return;
    const { generation, read, scroll } = current.current;
    const view = read();
    if (request.generation !== generation.current || Date.now() > request.expires || !view) {
      pending.current = null;
      return;
    }
    const { state, top } = view;
    const { index, key, size, fraction, screenY, run } = request.anchor;
    const item: MobileMessageRenderItem | undefined = state.data[index];
    if (item?.type !== 'message' || item.key !== key) {
      pending.current = null;
      return;
    }
    const position = state.positionAtIndex(index);
    if (position == null) return;
    let localY: number;
    if (immediate) {
      const node = run?.before.node;
      if (!run || !node || typeof node === 'number' || node.offsetHeight <= 0
        || Math.abs(node.offsetWidth - run.before.width) <= 1) return;
      localY = node.offsetTop + node.offsetHeight * run.fraction;
    } else {
      const nextSize = state.sizeAtIndex(index);
      const block = run && replies.get(item.message.key)?.get(run.key);
      if (!nextSize || nextSize === size || (run && block === run.before)) return;
      localY = block && run ? block.y + block.height * run.fraction : nextSize * fraction;
      request.expires = Math.min(request.expires, Date.now() + MOBILE_MVCP_SETTLE_QUIET_MS);
    }
    const max = state.contentLength - state.scrollLength;
    const offset = position + top + localY - screenY;
    if (immediate && offset > max) return;
    const target = Math.max(0, Math.min(max, offset));
    if (!Number.isFinite(target) || Math.abs(target - state.scroll) <= MOBILE_ANCHOR_VERIFY_TOLERANCE
      || (request.target !== undefined && Math.abs(target - request.target) <= MOBILE_ANCHOR_VERIFY_TOLERANCE)) return;
    if (!immediate) request.target = target;
    scroll(target, false);
    request.generation = generation.current;
  }, [replies]);
  const restore = useCallback(() => {
    if (!pending.current || frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      correct(false);
    });
  }, [correct]);

  const { collapsed, viewportKey, width } = input;
  useLayoutEffect(() => {
    correct(true);
    restore();
    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      pending.current = null;
      const next = current.current;
      if (collapsed === undefined || next.collapsed === undefined || next.collapsed === collapsed
        || viewportKey !== next.viewportKey || width === next.width) return;
      const view = next.read();
      const anchor = view && capture(view, replies);
      if (anchor) pending.current = {
        anchor, generation: next.generation.current, expires: Date.now() + SIDEBAR_MEASUREMENT_TIMEOUT_MS,
      };
    };
  }, [collapsed, viewportKey, width, correct, restore, replies]);
  const registry = useMemo(() => ({ replies, restore }), [replies, restore]);
  return { restore, registry: collapsed === undefined ? null : registry };
}
