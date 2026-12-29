import { useViewabilityAmount, type ViewAmountToken } from '@legendapp/list/react-native';
import { createContext, useCallback, useContext, useEffect, useRef, useState, type RefObject } from 'react';
import { Platform, type TextInstance, type ViewInstance } from 'react-native';
import { LegendListRowContext } from './listRowState';
import { useMessageHistoryActive, useMessageHistoryPositioning } from './messageHistoryActivity';
import { MessageListVisibilityContext, type MessageListVisibility } from './messageListVisibility';

type ViewportRow = { key: string; oversized: boolean };
export const MarkdownViewportRowContext = createContext<ViewportRow | null>(null);

export function useMarkdownViewportRow(rowKey: string, threshold: number) {
  const list = useContext(MessageListVisibilityContext);
  useEffect(() => () => list?.updateOversized(rowKey, false), [list, rowKey]);
  const [candidate, setCandidate] = useState<ViewportRow | null>(null);
  const current = useRef<ViewportRow | null>(null);
  useViewabilityAmount(useCallback(({ key, size, scrollSize, sizeVisible }: ViewAmountToken) => {
    const intersects = scrollSize > 0 && sizeVisible > 0;
    const oversized = intersects && scrollSize * 100 < size * threshold;
    if (oversized || current.current?.oversized) {
      list?.updateOversized(rowKey, oversized && key === rowKey && sizeVisible * 100 >= scrollSize * threshold);
    }
    const partial = Platform.OS === 'android' && intersects && sizeVisible * 100 < size * threshold;
    const track = oversized || partial;
    const previous = current.current;
    if (track ? previous?.key === key && previous.oversized === oversized : !previous) return;
    const next = track ? { key, oversized } : null;
    current.current = next;
    setCandidate(next);
  }, [list, rowKey, threshold]));
  return candidate?.key === rowKey ? candidate : null;
}

type CheckBlock = (viewport: { top: number; bottom: number } | undefined) => void;
const observations = new WeakMap<MessageListVisibility, { checks: Set<CheckBlock>; dispose: () => void }>();
const VIEWPORT_SETTLE_MS = 80;

function observeBlocks(list: MessageListVisibility, check: CheckBlock) {
  let observation = observations.get(list);
  if (!observation) {
    const checks = new Set<CheckBlock>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = list.onViewportChange(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const viewport = list.viewport?.();
        for (const measure of checks) measure(viewport);
      }, VIEWPORT_SETTLE_MS);
    });
    observation = { checks, dispose: () => { clearTimeout(timer); unsubscribe(); } };
    observations.set(list, observation);
  }
  observation.checks.add(check);
  return () => {
    observation.checks.delete(check);
    if (!observation.checks.size) {
      observation.dispose();
      observations.delete(list);
    }
  };
}

export function useMarkdownBlockViewport(rowActive: boolean, shown: boolean, textRef?: RefObject<TextInstance | null>) {
  const list = useContext(MessageListVisibilityContext);
  const row = useContext(MarkdownViewportRowContext);
  const active = useMessageHistoryActive();
  const foreground = useMessageHistoryPositioning();
  const viewRef = useRef<ViewInstance>(null);
  const ref = textRef ?? viewRef;
  const enabled = useContext(LegendListRowContext) && !!list?.viewport;
  const candidate = enabled && shown && foreground && active && row && (textRef || row.oversized) ? row.key : null;
  const [visibleRow, setVisibleRow] = useState<string | null>(null);
  const measure = useCallback<CheckBlock>((viewport) => {
    const bounds = ref.current?.getBoundingClientRect?.();
    setVisibleRow(bounds && viewport && bounds.bottom > bounds.top && viewport.bottom > viewport.top
      && bounds.bottom > viewport.top && bounds.top < viewport.bottom ? candidate : null);
  }, [candidate, ref]);
  const onLayout = useCallback(() => measure(list?.viewport?.()), [list, measure]);
  useEffect(() => {
    if (rowActive || !candidate || !list) {
      setVisibleRow(rowActive ? candidate : null);
      return;
    }
    measure(list.viewport?.());
    return observeBlocks(list, measure);
  }, [rowActive, candidate, list, measure]);
  return {
    ref: enabled ? ref : undefined,
    onLayout: !rowActive && candidate ? onLayout : undefined,
    visible: candidate !== null && visibleRow === candidate,
  };
}
