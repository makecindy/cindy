import { BOT_GROUP_ATTACHMENTS_MAX, type BotGroupAttachment } from '../../shared/botGroupChat.js';
import type { ChatContentBlock } from './chatServerMigration.js';

/** Settles every item a few at a time and preserves input order. */
export async function settleBounded<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<Array<PromiseSettledResult<R>>> {
  const results: Array<PromiseSettledResult<R>> = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      try { results[index] = { status: 'fulfilled', value: await run(items[index]!) }; }
      catch (reason) { results[index] = { status: 'rejected', reason }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export const TURN_DOWNLOAD_CONCURRENCY = 4;

export async function downloadTaskAttachments(
  contents: readonly ChatContentBlock[][],
  download: (mediaId: string) => Promise<BotGroupAttachment>,
  explicitCount = contents.length,
) {
  const explicitIds = new Set<string>();
  const mediaIds: string[] = [];
  const seen = new Set<string>();
  contents.forEach((content, index) => {
    const explicit = index < explicitCount;
    for (const block of content) {
      if (block.type !== 'media' || !block.mediaId) continue;
      if (explicit) explicitIds.add(block.mediaId);
      if (!seen.has(block.mediaId)) {
        seen.add(block.mediaId);
        mediaIds.push(block.mediaId);
      }
    }
  });
  const batch = mediaIds.slice(0, BOT_GROUP_ATTACHMENTS_MAX);
  const downloads = await settleBounded(batch, TURN_DOWNLOAD_CONCURRENCY, download);
  const attachments: BotGroupAttachment[] = [];
  let explicitDownloadFailed = false;
  downloads.forEach((result, index) => {
    if (result.status === 'fulfilled') attachments.push(result.value);
    else if (explicitIds.has(batch[index]!)) explicitDownloadFailed = true;
  });
  const explicitLimitReached = mediaIds.slice(BOT_GROUP_ATTACHMENTS_MAX).some(mediaId => explicitIds.has(mediaId));
  return {
    attachments,
    downloadFailed: attachments.length < downloads.length,
    limitReached: downloads.length < mediaIds.length,
    explicitDownloadFailed,
    explicitLimitReached,
  };
}

/** The values in order, or the first failure in input order (the former serial order). */
export function settledValues<R>(results: Array<PromiseSettledResult<R>>): R[] {
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
  return results.map(result => (result as PromiseFulfilledResult<R>).value);
}
