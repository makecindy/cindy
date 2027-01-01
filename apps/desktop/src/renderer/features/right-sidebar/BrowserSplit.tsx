import { createContext, useContext, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TabState } from './types';

type Pair = { top: string; bottom: string; ratio: number };

export interface BrowserPane {
  position: 'top' | 'bottom';
  focused: boolean;
  companionId: string;
  activate: () => void;
}

export const BrowserPaneContext = createContext<BrowserPane | null>(null);
export const useBrowserPane = () => useContext(BrowserPaneContext);

export function useBrowserSplit(
  sessionId: string | null,
  tabs: TabState[],
  activeId: string | null,
  hydrated: boolean,
) {
  const [pairs, setPairs] = useState<ReadonlyMap<string, Pair>>(() => new Map());
  const saved = sessionId ? pairs.get(sessionId) : undefined;
  const browsers = tabs.filter((tab) => tab.kind === 'web-browser');
  const top = browsers.find((tab) => tab.id === saved?.top);
  const bottom = browsers.find((tab) => tab.id === saved?.bottom);
  const valid = Boolean(top && bottom);
  const pair = valid && (saved?.top === activeId || saved?.bottom === activeId) ? saved : undefined;

  useEffect(() => {
    if (!hydrated || !sessionId || !saved || valid) return;
    setPairs((previous) => {
      if (previous.get(sessionId) !== saved) return previous;
      const next = new Map(previous);
      next.delete(sessionId);
      return next;
    });
  }, [hydrated, saved, sessionId, valid]);

  function save(next: Pair | null) {
    if (!sessionId) return;
    setPairs((previous) => {
      const entries = new Map(previous);
      if (next) entries.set(sessionId, next);
      else entries.delete(sessionId);
      return entries;
    });
  }

  function splitBelow(id: string) {
    const upper = browsers.find((tab) => tab.id === activeId && tab.id !== id)
      ?? browsers.find((tab) => tab.id !== id);
    if (upper && browsers.some((tab) => tab.id === id)) {
      save({ top: upper.id, bottom: id, ratio: 50 });
    }
  }

  return {
    pair,
    bottom: pair ? bottom : undefined,
    upperTabs: pair ? tabs.filter((tab) => tab.id !== pair.bottom) : tabs,
    splitBelow: sessionId && browsers.length >= 2 && !pair ? splitBelow : undefined,
    merge: () => save(null),
    swap: () => pair && save({ ...pair, top: pair.bottom, bottom: pair.top }),
    resize: (ratio: number) => pair && save({ ...pair, ratio: Math.max(20, Math.min(80, ratio)) }),
  };
}

export function BrowserSplitDivider({ ratio, resize }: { ratio: number; resize: (percent: number) => void }) {
  const { t } = useTranslation();
  return (
    <div
      role="separator"
      aria-label={t('rightSidebar.browserSplit.resize')}
      aria-orientation="horizontal"
      aria-valuemin={20}
      aria-valuemax={80}
      aria-valuenow={Math.round(ratio)}
      tabIndex={0}
      className="group flex h-2 shrink-0 touch-none select-none items-center justify-center border-y border-[var(--border-default)] hover:bg-[var(--surface-hover)] focus-visible:outline focus-visible:outline-[var(--focus-ring)]"
      style={{ cursor: 'row-resize', order: 1 }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        const divider = event.currentTarget;
        if (!divider.hasPointerCapture(event.pointerId)) return;
        const container = divider.parentElement!;
        const available = container.clientHeight - divider.offsetHeight - (divider.nextElementSibling?.clientHeight ?? 0);
        if (available > 0) resize(100 * (event.clientY - container.getBoundingClientRect().top - divider.offsetHeight / 2) / available);
      }}
      onDoubleClick={() => resize(50)}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        resize(ratio + (event.key === 'ArrowUp' ? -5 : 5));
      }}
    >
      <span className="h-0.5 w-8 rounded-full bg-[var(--text-tertiary)] group-hover:bg-[var(--focus-ring)]" />
    </div>
  );
}
