import { useEffect, useState } from 'react';

import { findSplitChildByPanelKind, setSplitChildFraction, type Layout } from '../../shared/layoutTree';
import { RSB_FRACTION_KEY_PREFIX, RSB_FRACTION_LAST_KEY } from '@/lib/sessionLayoutPrefs';

const DEFAULT_FRACTION = 0.5;
const MIN_FRACTION = 0.1;
const MAX_FRACTION = 0.9;

const RIGHT_TABS_KIND = 'right-tabs';

export const RIGHT_SIDEBAR_MIN_WIDTH = 280;
export const CHAT_AREA_MIN_WIDTH = 400;
export const RIGHT_SIDEBAR_AVAILABLE_WIDTH_FALLBACK = 1200;

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_FRACTION;
  return Math.min(MAX_FRACTION, Math.max(MIN_FRACTION, value));
}

export type ResizeEdge = 'left' | 'right';

function readLayoutState(layout: Layout): { fraction: number; edge: ResizeEdge } {
  const ref = findSplitChildByPanelKind(layout, RIGHT_TABS_KIND);
  return {
    fraction: ref ? clampFraction(ref.fraction) : DEFAULT_FRACTION,
    edge: ref && ref.childIndex === 0 ? 'right' : 'left',
  };
}

function readTreeState(): { fraction: number; edge: ResizeEdge } {
  try {
    return readLayoutState(window.electronAPI.layout.getStateSync().layout);
  } catch {
    return { fraction: DEFAULT_FRACTION, edge: 'left' };
  }
}

function persistTreeFraction(fraction: number): void {
  try {
    const layout = window.electronAPI.layout.getStateSync().layout;
    const ref = findSplitChildByPanelKind(layout, RIGHT_TABS_KIND);
    if (!ref) return;
    const op = setSplitChildFraction(layout, ref.splitId, ref.childIndex, clampFraction(fraction));
    if (!op.applied) return;
    void window.electronAPI.layout.set(op.layout);
  } catch {
  }
}

let legacyMigrationResult: number | null | undefined;
export function migrateLegacyRsbFraction(): number | null {
  if (legacyMigrationResult !== undefined) return legacyMigrationResult;
  let migrated: number | null = null;
  try {
    const raw = localStorage.getItem(RSB_FRACTION_LAST_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) migrated = clampFraction(parsed);
    }
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(RSB_FRACTION_KEY_PREFIX)) doomed.push(key);
    }
    for (const key of doomed) localStorage.removeItem(key);
  } catch {
  }
  legacyMigrationResult = migrated;
  if (migrated !== null) persistTreeFraction(migrated);
  return migrated;
}

export function __resetRsbFractionMigrationForTests(): void {
  legacyMigrationResult = undefined;
}

function fractionToWidth(fraction: number, availableWidth: number): number {
  const maxWidth = Math.max(RIGHT_SIDEBAR_MIN_WIDTH, availableWidth - CHAT_AREA_MIN_WIDTH);
  return Math.min(
    maxWidth,
    Math.max(RIGHT_SIDEBAR_MIN_WIDTH, Math.round(fraction * availableWidth)),
  );
}

export interface RightSidebarResizeResult {
  width: number;
  resizeEdge: ResizeEdge;
}

export function useRightSidebarResize(
  availableWidth: number = RIGHT_SIDEBAR_AVAILABLE_WIDTH_FALLBACK,
): RightSidebarResizeResult {
  const [initialTree] = useState(() => readTreeState());
  const [fraction, setFraction] = useState(() => {
    const migrated = migrateLegacyRsbFraction();
    return migrated ?? initialTree.fraction;
  });
  const [resizeEdge, setResizeEdge] = useState<ResizeEdge>(initialTree.edge);

  useEffect(
    () =>
      window.electronAPI.layout.onChanged(({ layout }) => {
        const next = readLayoutState(layout);
        setFraction(next.fraction);
        setResizeEdge(next.edge);
      }),
    [],
  );

  return { width: fractionToWidth(fraction, availableWidth), resizeEdge };
}
