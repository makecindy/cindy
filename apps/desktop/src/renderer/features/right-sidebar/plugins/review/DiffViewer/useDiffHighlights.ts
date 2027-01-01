import { useEffect, useMemo, useState } from 'react';

import type { FileDiff } from '@/lib/gitReview.types';
import type { DiffRenderRow } from './diffRows';
import {
  collectHighlightPlan,
  getCachedHighlight,
  highlightLines,
  languageFromPath,
  type HighlightLineEntry,
} from './highlight';

interface HighlightState {
  signature: string;
  values: Map<string, string>;
}

const EMPTY_HIGHLIGHTS = new Map<string, string>();

export function useDiffHighlights(diff: FileDiff, rows: readonly DiffRenderRow[]): ReadonlyMap<string, string> {
  const language = useMemo(() => languageFromPath(diff.path), [diff.path]);
  const plan = useMemo(() => {
    const { lines, skip } = collectHighlightPlan(rows);
    const signature = skip
      ? `${diff.id}:${language}:skip`
      : `${diff.id}:${language}:${hashHighlightLines(lines)}`;
    return { lines, skip, signature };
  }, [diff.id, language, rows]);
  const [state, setState] = useState<HighlightState>({ signature: '', values: EMPTY_HIGHLIGHTS });
  const cachedHighlights = useMemo(() => {
    if (plan.skip) return EMPTY_HIGHLIGHTS;
    const values = new Map<string, string>();
    for (const line of plan.lines) {
      const html = getCachedHighlight(language, line.content);
      if (html !== undefined) values.set(line.key, html);
    }
    return values;
  }, [language, plan]);

  useEffect(() => {
    if (typeof Worker === 'undefined' || plan.skip) return;
    if (plan.lines.length === 0) return;
    if (cachedHighlights.size === plan.lines.length) {
      setState((current) =>
        current.signature === plan.signature
          ? current
          : { signature: plan.signature, values: cachedHighlights },
      );
      return;
    }

    let cancelled = false;
    void (async () => {
      const byContent = await highlightLines(
        language,
        plan.lines.map((line) => line.content),
      );
      if (cancelled) return;
      const values = new Map<string, string>();
      for (const line of plan.lines) {
        const html = byContent.get(line.content);
        if (html) values.set(line.key, html);
      }
      setState({ signature: plan.signature, values });
    })();

    return () => {
      cancelled = true;
    };
  }, [cachedHighlights, language, plan]);

  return state.signature === plan.signature ? state.values : cachedHighlights;
}

function hashHighlightLines(lines: readonly HighlightLineEntry[]): string {
  let hash = 5381;
  for (const line of lines) {
    for (let i = 0; i < line.key.length; i += 1) {
      hash = ((hash << 5) + hash) ^ line.key.charCodeAt(i);
    }
    for (let i = 0; i < line.content.length; i += 1) {
      hash = ((hash << 5) + hash) ^ line.content.charCodeAt(i);
    }
  }
  return `${lines.length}:${hash >>> 0}`;
}
