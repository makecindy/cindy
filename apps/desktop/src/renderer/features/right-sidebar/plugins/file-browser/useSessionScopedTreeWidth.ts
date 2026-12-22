import { useCallback, useEffect, useRef } from 'react';

import {
  useHorizontalResize,
  type HorizontalResizeResult,
} from '@/hooks/useHorizontalResize';
import {
  RSB_TREE_WIDTH_KEY_PREFIX,
  RSB_TREE_WIDTH_LAST_KEY,
} from '@/lib/sessionLayoutPrefs';

export const TREE_DEFAULT_WIDTH = 200;
export const TREE_MIN_WIDTH = 140;
export const TREE_MAX_WIDTH = 500;

function readNumber(key: string): number | null {
  try {
    const v = localStorage.getItem(key);
    if (v === null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function readWidthForSession(sessionId: string | null): number {
  if (!sessionId) return TREE_DEFAULT_WIDTH;
  const perSession = readNumber(`${RSB_TREE_WIDTH_KEY_PREFIX}${sessionId}`);
  if (perSession !== null) return perSession;
  const last = readNumber(RSB_TREE_WIDTH_LAST_KEY);
  if (last !== null) return last;
  return TREE_DEFAULT_WIDTH;
}

function persistLast(width: number): void {
  try {
    localStorage.setItem(RSB_TREE_WIDTH_LAST_KEY, String(width));
  } catch {
  }
}

function removePerSession(sessionId: string | null): void {
  if (!sessionId) return;
  try {
    localStorage.removeItem(`${RSB_TREE_WIDTH_KEY_PREFIX}${sessionId}`);
  } catch {
  }
}

export interface SessionScopedTreeWidthOptions {
  sessionId: string | null;
  dynamicTreeMax: number;
}

export function useSessionScopedTreeWidth({
  sessionId,
  dynamicTreeMax,
}: SessionScopedTreeWidthOptions): HorizontalResizeResult {
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const storageKey = sessionId
    ? `${RSB_TREE_WIDTH_KEY_PREFIX}${sessionId}`
    : `${RSB_TREE_WIDTH_KEY_PREFIX}__none__`;

  const initialDefaultWidth = useRef(readWidthForSession(sessionId)).current;

  const inner = useHorizontalResize({
    storageKey,
    defaultWidth: initialDefaultWidth,
    minWidth: TREE_MIN_WIDTH,
    maxWidth: dynamicTreeMax,
    invert: true,
  });

  const innerSetWidthRef = useRef(inner.setWidth);
  innerSetWidthRef.current = inner.setWidth;
  const innerIsDraggingRef = useRef(inner.isDragging);
  innerIsDraggingRef.current = inner.isDragging;

  useEffect(() => {
    if (innerIsDraggingRef.current) return;
    const next = readWidthForSession(sessionId);
    innerSetWidthRef.current(next);
  }, [sessionId]);

  const prevDraggingRef = useRef(inner.isDragging);
  useEffect(() => {
    const wasDragging = prevDraggingRef.current;
    prevDraggingRef.current = inner.isDragging;
    if (wasDragging && !inner.isDragging && sessionIdRef.current) {
      persistLast(inner.width);
    }
  }, [inner.isDragging, inner.width]);

  const setWidth = useCallback(
    (next: number) => {
      inner.setWidth(next);
      if (sessionIdRef.current) persistLast(next);
    },
    [inner],
  );

  const resetWidth = useCallback(() => {
    inner.setWidth(TREE_DEFAULT_WIDTH);
    removePerSession(sessionIdRef.current);
    if (sessionIdRef.current) persistLast(TREE_DEFAULT_WIDTH);
  }, [inner]);

  return {
    width: inner.width,
    isDragging: inner.isDragging,
    handleDragStart: inner.handleDragStart,
    resetWidth,
    setWidth,
  };
}
