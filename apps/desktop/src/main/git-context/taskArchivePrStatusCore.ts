import { prStatusKey, type PrStatusResult } from '@cindy/maker-shared';
import type { SessionPrRef } from './prRefsStore.js';
import type { TaskArchiveSnapshot } from '@cindy/maker-shared/ghost-card-task-archive';

export const MAX_TASK_ARCHIVE_PRS = 30;
export const PR_STATUS_BATCH = 10;
type Lookup = (refs: SessionPrRef[]) => Promise<PrStatusResult[]>;

export type TaskArchivePrStatusResult = TaskArchiveSnapshot & { latestMergedAt?: number };

function readMergedAtMs(status: PrStatusResult): number | undefined {
  if (!status.ok || status.status !== 'merged') return undefined;
  const raw = status.metadata?.merged_at;
  if (typeof raw !== 'string' || !raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export async function optedInArchiveStatus(refs: SessionPrRef[], cardKeys: ReadonlySet<string>, lookup?: Lookup): Promise<TaskArchivePrStatusResult> {
  if (!refs.length || refs.length > MAX_TASK_ARCHIVE_PRS) return { status: 'disabled' };
  const identities = new Set(Array.from(cardKeys, key => key.includes(':') ? key : `github:github.com/${key}`));
  if (!refs.some(ref => identities.has(prStatusKey(ref)))) return { status: 'disabled' };
  return blockingArchiveStatus(refs, lookup);
}

export async function blockingArchiveStatus(refs: SessionPrRef[], lookup?: Lookup): Promise<TaskArchivePrStatusResult> {
  if (!lookup) return { status: 'waiting' };
  let latestMergedAt: number | undefined;
  let allMergedAtKnown = true;
  for (let i = 0; i < refs.length; i += PR_STATUS_BATCH) {
    const batch = refs.slice(i, i + PR_STATUS_BATCH);
    const statuses = await lookup(batch);
    if (statuses.some(status => status.ok && status.status === 'closed')) return { status: 'disabled' };
    if (statuses.some(status => status.ok && (status.status === 'open' || status.status === 'draft')))
      return { status: 'waiting', hasUnmergedPr: true };
    if (statuses.length !== batch.length || !statuses.every(status => status.ok && status.status === 'merged')) return { status: 'waiting' };
    for (const status of statuses) {
      const mergedAt = readMergedAtMs(status);
      if (mergedAt === undefined) {
        allMergedAtKnown = false;
      } else if (latestMergedAt === undefined || mergedAt > latestMergedAt) {
        latestMergedAt = mergedAt;
      }
    }
  }
  return allMergedAtKnown && latestMergedAt !== undefined ? { status: 'ready', latestMergedAt } : { status: 'ready' };
}
