import { useLayoutEffect, type RefObject } from 'react';

import { acquireAppInteractionLock } from '@/lib/appInteractionLock';

export function useExclusiveLayer(
  rootRef: RefObject<HTMLElement | null>,
  focusTargetRef?: RefObject<HTMLElement | null>,
): void {
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    const releaseLock = acquireAppInteractionLock();
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusInside = () => (focusTargetRef?.current ?? root).focus();
    focusInside();

    const inerted = new Set<HTMLElement>();
    const makeInert = (node: Node) => {
      if (node instanceof HTMLElement && node !== root && !node.contains(root) && !node.inert) {
        node.inert = true;
        inerted.add(node);
      }
    };
    const host = root.parentElement;
    if (host) for (const child of Array.from(host.children)) makeInert(child);
    const observer = host
      ? new MutationObserver((records) => {
          for (const record of records) record.addedNodes.forEach(makeInert);
        })
      : null;
    observer?.observe(host!, { childList: true });

    const onFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && !root.contains(event.target)) focusInside();
    };
    document.addEventListener('focusin', onFocusIn, true);

    return () => {
      observer?.disconnect();
      document.removeEventListener('focusin', onFocusIn, true);
      for (const el of inerted) el.inert = false;
      releaseLock();
      opener?.focus();
    };
  }, [rootRef, focusTargetRef]);
}
