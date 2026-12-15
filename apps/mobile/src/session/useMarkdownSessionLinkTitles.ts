import { useRef } from 'react';
import { extractSessionLinkIds } from '@/session/sessionLinks';
import { useRemoteSessionTitles } from '@/session/remoteSessionStore';

const EMPTY_SESSION_LINK_IDS: readonly string[] = [];

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function useMarkdownSessionLinkTitles(
  text: string,
): Record<string, string> | undefined {
  const prevTextRef = useRef<string | undefined>(undefined);
  const prevIdsRef = useRef<readonly string[]>(EMPTY_SESSION_LINK_IDS);
  if (prevTextRef.current !== text) {
    prevTextRef.current = text;
    const extracted = extractSessionLinkIds(text);
    const next = extracted.length === 0 ? EMPTY_SESSION_LINK_IDS : extracted;
    if (!sameStringList(prevIdsRef.current, next)) {
      prevIdsRef.current = next;
    }
  }
  return useRemoteSessionTitles(prevIdsRef.current);
}
