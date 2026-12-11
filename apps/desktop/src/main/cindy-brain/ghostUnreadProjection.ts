import type { InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { GhostUnreadEntry } from './ghostUnreadStore.js';

export function projectVisibleGhostUnread(
  entries: readonly GhostUnreadEntry[],
  ghosts: readonly InstalledGhost[],
): GhostUnreadEntry[] {
  if (entries.length === 0) return [];
  const availableByInstanceId = new Map(
    ghosts.map((ghost) => [installedGhostStoragePart(ghost), ghost]),
  );
  const uniqueByGhostId = new Map<string, InstalledGhost>();
  const ambiguousGhostIds = new Set<string>();
  for (const ghost of ghosts) {
    const ghostId = ghost.manifest.id;
    if (ambiguousGhostIds.has(ghostId)) continue;
    if (uniqueByGhostId.has(ghostId)) {
      uniqueByGhostId.delete(ghostId);
      ambiguousGhostIds.add(ghostId);
      continue;
    }
    uniqueByGhostId.set(ghostId, ghost);
  }
  return entries.filter((entry) =>
    isGhostUnreadProjectable(
      availableByInstanceId.get(entry.ghostId) ?? uniqueByGhostId.get(entry.ghostId) ?? null,
    ),
  );
}

export function ghostDeclaresBadge(ghost: InstalledGhost | null | undefined): boolean {
  return ghost?.manifest.badge === true;
}

export function isGhostUnreadProjectable(ghost: InstalledGhost | null | undefined): boolean {
  return ghostDeclaresBadge(ghost) && ghost?.enabled === true;
}

export function selectRevokedGhostUnreadIds(
  entries: readonly { ghostId: string }[],
  ghosts: readonly InstalledGhost[],
  rosterAuthoritative = false,
): string[] {
  if (entries.length === 0) return [];
  if (ghosts.length === 0 && !rosterAuthoritative) return [];
  const stillDeclared = new Set(
    ghosts.filter(ghostDeclaresBadge).map(installedGhostStoragePart),
  );
  return entries.map((entry) => entry.ghostId).filter((id) => !stillDeclared.has(id));
}
