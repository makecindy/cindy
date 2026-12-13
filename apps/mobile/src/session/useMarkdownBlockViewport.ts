import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Platform, type ViewInstance } from 'react-native';
import { useMessageHistoryPositioning } from './messageHistoryActivity';
import { MessageListVisibilityContext, type MessageListVisibility } from './messageListVisibility';
import { TableDocumentRowContext } from './TableMessageDocument';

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

export function useMarkdownBlockViewport(rowActive: boolean, shown: boolean) {
  const list = useContext(MessageListVisibilityContext);
  const row = useContext(TableDocumentRowContext);
  const foreground = useMessageHistoryPositioning();
  const ref = useRef<ViewInstance>(null);
  const enabled = Platform.OS === 'android' && !!row && !!list?.viewport;
  const candidate = enabled && shown && foreground && row.visible ? row : null;
  const [visibleRow, setVisibleRow] = useState<typeof row>(null);
  const measure = useCallback<CheckBlock>((viewport) => {
    const bounds = ref.current?.getBoundingClientRect?.();
    setVisibleRow(bounds && viewport && bounds.bottom > bounds.top && viewport.bottom > viewport.top
      && bounds.bottom > viewport.top && bounds.top < viewport.bottom ? candidate : null);
  }, [candidate]);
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
