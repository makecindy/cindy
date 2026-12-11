import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';

import {
  getMessageStreamIndicatorResizeTargets,
  measureMessageStreamIndicatorClearanceOffset,
} from '@/components/chat/messageStreamIndicatorPosition';

export interface ComposerOverlayMetrics {
  overlayHeight: number;
  bottomCenterClearanceOffset: number | undefined;
}

const INITIAL_METRICS: ComposerOverlayMetrics = {
  overlayHeight: 200,
  bottomCenterClearanceOffset: undefined,
};

export function useComposerOverlayMetrics(overlayEl: HTMLElement | null): ComposerOverlayMetrics {
  const [metrics, setMetrics] = useState(INITIAL_METRICS);

  useLayoutEffect(() => {
    if (!overlayEl) return;
    let last: ComposerOverlayMetrics | null = null;
    const measure = (sync: boolean) => {
      const next: ComposerOverlayMetrics = {
        overlayHeight: overlayEl.offsetHeight,
        bottomCenterClearanceOffset: measureMessageStreamIndicatorClearanceOffset(overlayEl),
      };
      if (
        last &&
        last.overlayHeight === next.overlayHeight &&
        last.bottomCenterClearanceOffset === next.bottomCenterClearanceOffset
      ) {
        return;
      }
      last = next;
      const apply = () =>
        setMetrics((previous) =>
          previous.overlayHeight === next.overlayHeight &&
          previous.bottomCenterClearanceOffset === next.bottomCenterClearanceOffset
            ? previous
            : next,
        );
      if (sync) flushSync(apply);
      else apply();
    };
    const ro = new ResizeObserver(() => measure(true));
    let observedTargets = new Set<HTMLElement>();
    const syncResizeTargets = () => {
      const nextTargets = new Set(getMessageStreamIndicatorResizeTargets(overlayEl));
      for (const target of observedTargets) {
        if (!nextTargets.has(target)) ro.unobserve(target);
      }
      for (const target of nextTargets) {
        if (!observedTargets.has(target)) ro.observe(target);
      }
      observedTargets = nextTargets;
    };

    syncResizeTargets();
    measure(false);
    const mutationObserver = new MutationObserver(() => {
      syncResizeTargets();
      ro.unobserve(overlayEl);
      ro.observe(overlayEl);
    });
    mutationObserver.observe(overlayEl, { childList: true, subtree: true });
    return () => {
      mutationObserver.disconnect();
      ro.disconnect();
    };
  }, [overlayEl]);

  return metrics;
}
