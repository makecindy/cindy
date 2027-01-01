import { useCallback, useMemo, useRef, useState } from 'react';
import type { ChatSessionFileContextValue } from '@/components/chat/ChatSessionFileContext';
import { generatedFilesCheckKey } from '@/components/chat/GeneratedFilesCard';
import type { RenderItem } from '@/components/chat/messageWorkGroups';

const EMPTY_CANDIDATES: ReadonlyMap<string, string> = new Map();
const EMPTY_VISIBLE_KEYS: ReadonlySet<string> = new Set();

function mapsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

export function useBotGeneratedFileDeliveries(
  items: readonly RenderItem[],
  scope: ChatSessionFileContextValue,
) {
  const previousCandidatesRef = useRef<ReadonlyMap<string, string>>(EMPTY_CANDIDATES);
  const candidates = useMemo(() => {
    let map: Map<string, string> | null = null;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type !== 'generated_files') continue;
      map ??= new Map<string, string>();
      map.set(
        item.key,
        generatedFilesCheckKey(item.files, item.turnStartMs, item.turnEndMs, item.turnSealed),
      );
    }
    const next: ReadonlyMap<string, string> = map ?? EMPTY_CANDIDATES;
    if (mapsEqual(previousCandidatesRef.current, next)) {
      return previousCandidatesRef.current;
    }
    previousCandidatesRef.current = next;
    return next;
  }, [items]);
  const current = useRef({ scope, candidates });
  current.current = { scope, candidates };
  const [checked, setChecked] = useState({ scope, visible: new Set<string>() });
  const onGeneratedFilesVisibilityChange = useCallback((checkKey: string, visible: boolean) => {
    if (current.current.scope !== scope) return;
    const valid = new Set(current.current.candidates.values());
    if (!valid.has(checkKey)) return;
    setChecked((previous) => {
      const next = new Set(previous.scope === scope
        ? [...previous.visible].filter((key) => valid.has(key)) : []);
      if (visible) next.add(checkKey);
      else next.delete(checkKey);
      if (previous.scope === scope && next.size === previous.visible.size
        && [...next].every((key) => previous.visible.has(key))) return previous;
      return { scope, visible: next };
    });
  }, [scope]);
  const visibleGeneratedFileKeys = useMemo(() => {
    if (candidates.size === 0 || checked.scope !== scope || checked.visible.size === 0) {
      return EMPTY_VISIBLE_KEYS;
    }
    const next = new Set<string>();
    for (const [key, fingerprint] of candidates) {
      if (checked.visible.has(fingerprint)) next.add(key);
    }
    return next.size === 0 ? EMPTY_VISIBLE_KEYS : next;
  }, [candidates, checked, scope]);
  return { visibleGeneratedFileKeys, onGeneratedFilesVisibilityChange };
}
