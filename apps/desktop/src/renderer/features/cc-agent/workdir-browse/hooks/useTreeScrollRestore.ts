import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import {
  computeTreeRestoreScrollTop,
  computeTreeScrollAnchor,
  loadTreeScrollAnchor,
  saveTreeScrollAnchor,
  type TreeScrollAnchor,
} from '../lib/treeScrollStore';
import type { TreeRow } from '../lib/treeRows';

const RESTORE_EPSILON_PX = 1;

export function useTreeScrollRestore(
  scope: string,
  treeKey: string,
  rows: readonly TreeRow[],
  containerRef: RefObject<HTMLElement | null>,
  active = true,
): () => void {
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const scopeRef = useRef(scope);
  const treeKeyRef = useRef(treeKey);
  const lastAnchorRef = useRef<TreeScrollAnchor | null>(null);
  const awaitTopRestoreRef = useRef(false);
  const pendingRestoreRef = useRef(true);
  const programmaticScrollRef = useRef<number | null>(null);
  if (scopeRef.current !== scope) {
    const previousScope = scopeRef.current;
    scopeRef.current = scope;
    const sameTree = treeKeyRef.current === treeKey;
    treeKeyRef.current = treeKey;
    if (sameTree) {
      if (!loadTreeScrollAnchor(scope)) {
        const inherited = lastAnchorRef.current ?? loadTreeScrollAnchor(previousScope);
        if (inherited) saveTreeScrollAnchor(scope, inherited);
      }
    } else {
      lastAnchorRef.current = null;
      awaitTopRestoreRef.current = true;
    }
    pendingRestoreRef.current = true;
  }
  const activeRef = useRef(active);
  if (activeRef.current !== active) {
    activeRef.current = active;
    if (active) pendingRestoreRef.current = true;
  }

  const tryRestore = useCallback((): boolean => {
    const el = containerRef.current;
    if (!el || el.clientHeight === 0) return false;
    const anchor = loadTreeScrollAnchor(scopeRef.current);
    if (!anchor) {
      if (awaitTopRestoreRef.current) {
        awaitTopRestoreRef.current = false;
        if (el.scrollTop !== 0) {
          programmaticScrollRef.current = 0;
          el.scrollTop = 0;
        }
      }
      pendingRestoreRef.current = false;
      return true;
    }
    const target = computeTreeRestoreScrollTop(rowsRef.current, anchor);
    if (target === null) return false;
    const maxScroll =
      el.scrollHeight > 0 ? Math.max(0, el.scrollHeight - el.clientHeight) : target;
    const clamped = Math.min(target, maxScroll);
    if (Math.abs(el.scrollTop - clamped) >= RESTORE_EPSILON_PX) {
      programmaticScrollRef.current = clamped;
      el.scrollTop = clamped;
    }
    return true;
  }, [containerRef]);

  useLayoutEffect(() => {
    if (pendingRestoreRef.current && active) tryRestore();
  }, [active, rows, scope, tryRestore]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastHeight = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const height = el.clientHeight;
      const wasHidden = lastHeight === 0;
      lastHeight = height;
      if (height > 0 && (pendingRestoreRef.current || wasHidden)) tryRestore();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [containerRef, tryRestore]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const takeover = () => {
      pendingRestoreRef.current = false;
    };
    el.addEventListener('pointerdown', takeover, { passive: true });
    return () => el.removeEventListener('pointerdown', takeover);
  }, [containerRef]);

  const onScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el || el.clientHeight === 0) return;
    const current = computeTreeScrollAnchor(rowsRef.current, el.scrollTop);
    if (current) lastAnchorRef.current = current;
    if (pendingRestoreRef.current) {
      const anchor = loadTreeScrollAnchor(scopeRef.current);
      const expected = programmaticScrollRef.current;
      programmaticScrollRef.current = null;
      if (expected !== null && Math.abs(el.scrollTop - expected) < RESTORE_EPSILON_PX) return;
      if (anchor && current && current.rowKey === anchor.rowKey) return;
    }
    if (!current) return;
    pendingRestoreRef.current = false;
    saveTreeScrollAnchor(scopeRef.current, current);
  }, [containerRef]);

  return onScroll;
}
