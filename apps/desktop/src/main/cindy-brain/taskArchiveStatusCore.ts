import { readGhostCardSupersededBy } from '@cindy/maker-shared/ghost-card-form';
import type { TaskArchiveSnapshot } from '@cindy/maker-shared/ghost-card-task-archive';
import { readTaskArchiveButton } from './cardHtmlRead.js';

interface TaskArchiveReads {
  eligible(): boolean;
  cards(sessionId: string): Promise<ReadonlyArray<{ html: string }>>;
  revision(sessionId: string): Promise<string | undefined>;
  status(sessionId: string, keys: ReadonlySet<string>): Promise<TaskArchiveSnapshot>;
}

export async function readArchiveStatusForTask(sessionId: string, reads: TaskArchiveReads): Promise<TaskArchiveSnapshot> {
  if (!reads.eligible()) return { status: 'disabled' };
  const rows = await reads.cards(sessionId);
  if (!reads.eligible()) return { status: 'disabled' };
  const keys = new Set<string>();
  for (const { html } of rows) {
    const button = readTaskArchiveButton(html);
    if (button?.auto && !readGhostCardSupersededBy(html)) keys.add(button.key);
  }
  if (!keys.size) return { status: 'disabled', optedOut: true };
  const humanRevision = await reads.revision(sessionId);
  if (humanRevision === undefined || !reads.eligible()) return { status: 'disabled' };
  const snapshot = await reads.status(sessionId, keys);
  return reads.eligible() && snapshot.status !== 'disabled' ? { ...snapshot, humanRevision } : { status: 'disabled' };
}
