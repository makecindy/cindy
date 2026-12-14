import { useSyncExternalStore } from 'react';

type SessionOrdinalBadgeMap = ReadonlyMap<string, string> | null;

let currentBadges: SessionOrdinalBadgeMap = null;
const listeners = new Set<() => void>();

export function setSessionOrdinalBadges(next: SessionOrdinalBadgeMap): void {
  if (next === currentBadges) return;
  currentBadges = next;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSessionOrdinalBadge(sessionId: string): string | null {
  return useSyncExternalStore(subscribe, () => currentBadges?.get(sessionId) ?? null);
}

export function SessionOrdinalBadgeKbd({ label }: { label: string }) {
  const macParts = label.match(/^([⌃⌥⇧⌘]+)(.+)$/);
  return (
    <kbd
      aria-hidden
      className="flex select-none items-center gap-px rounded-[4px] bg-[color-mix(in_srgb,currentColor_10%,transparent)] px-1.5 py-0.5 text-11 font-normal leading-none text-current"
    >
      {macParts ? (
        <>
          <span className="text-13 leading-none">{macParts[1]}</span>
          <span>{macParts[2]}</span>
        </>
      ) : (
        label
      )}
    </kbd>
  );
}
