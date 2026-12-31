import { readGhostCardSupersededBy } from '@cindy/maker-shared/ghost-card-form';
import type { TaskArchiveSnapshot } from '@cindy/maker-shared/ghost-card-task-archive';
import { readTaskArchiveButton } from './cardHtmlRead.js';

interface TaskArchiveHumanInfo {
  revision: string;
  lastHumanAt: number | null;
}

interface TaskArchivePrStatus extends TaskArchiveSnapshot {
  latestMergedAt?: number;
}

interface TaskArchiveReads {
  eligible(): boolean;
  cards(sessionId: string): Promise<ReadonlyArray<{ html: string; updatedAt?: number }>>;
  restoredAt?(sessionId: string): number | null | undefined;
  revision(sessionId: string): Promise<string | TaskArchiveHumanInfo | undefined>;
  status(sessionId: string, keys: ReadonlySet<string>): Promise<TaskArchivePrStatus>;
}

function normalizeHumanInfo(value: string | TaskArchiveHumanInfo | undefined): TaskArchiveHumanInfo | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? { revision: value, lastHumanAt: null } : value;
}

function isSuppressedByRestore(
  restored: number,
  latestMergedAt: number | undefined,
  latestCardUpdatedAt: number | undefined,
): boolean {
  if (latestMergedAt !== undefined) return latestMergedAt <= restored;
  return latestCardUpdatedAt === undefined || latestCardUpdatedAt <= restored;
}

export async function readArchiveStatusForTask(sessionId: string, reads: TaskArchiveReads): Promise<TaskArchiveSnapshot> {
  if (!reads.eligible()) return { status: 'disabled' };
  const rows = await reads.cards(sessionId);
  if (!reads.eligible()) return { status: 'disabled' };
  const keys = new Set<string>();
  let latestCardUpdatedAt: number | undefined;
  for (const { html, updatedAt } of rows) {
    const button = readTaskArchiveButton(html);
    if (button?.auto && !readGhostCardSupersededBy(html)) {
      keys.add(button.key);
      if (typeof updatedAt === 'number' && Number.isFinite(updatedAt)) {
        latestCardUpdatedAt = latestCardUpdatedAt === undefined ? updatedAt : Math.max(latestCardUpdatedAt, updatedAt);
      }
    }
  }
  if (!keys.size) return { status: 'disabled', optedOut: true };
  const restored = reads.restoredAt?.(sessionId);
  if (restored === null || !reads.eligible()) return { status: 'disabled' };
  const humanInfo = normalizeHumanInfo(await reads.revision(sessionId));
  if (!humanInfo || !reads.eligible()) return { status: 'disabled' };
  const { latestMergedAt, ...snapshot } = await reads.status(sessionId, keys);
  if (!reads.eligible() || snapshot.status === 'disabled') return { status: 'disabled' };
  const freshRestored = reads.restoredAt ? reads.restoredAt(sessionId) : restored;
  if (freshRestored === null || !reads.eligible()) return { status: 'disabled' };
  const freshHumanInfo = normalizeHumanInfo(await reads.revision(sessionId));
  if (!freshHumanInfo || !reads.eligible()) return { status: 'disabled' };
  if (snapshot.status === 'ready') {
    if (latestMergedAt === undefined && freshHumanInfo.revision !== humanInfo.revision) return { status: 'disabled' };
    if (typeof freshRestored === 'number' && isSuppressedByRestore(freshRestored, latestMergedAt, latestCardUpdatedAt)) {
      return { status: 'disabled', optedOut: true };
    }
    if (
      typeof freshHumanInfo.lastHumanAt === 'number' &&
      typeof latestMergedAt === 'number' &&
      freshHumanInfo.lastHumanAt > latestMergedAt
    ) {
      return { status: 'disabled', optedOut: true };
    }
  }
  return { ...snapshot, humanRevision: freshHumanInfo.revision };
}
