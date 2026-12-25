import type { Session } from '@/lib/ccAgent.types';

export function mergeSessionSources(
  local: readonly Session[],
  remote: readonly Session[],
): Session[] {
  if (remote.length === 0) return local as Session[];
  const localIds = new Set(local.map((s) => s.id));
  const merged: Session[] = [...local];
  for (const s of remote) {
    if (!localIds.has(s.id)) merged.push(s);
  }
  return merged;
}
