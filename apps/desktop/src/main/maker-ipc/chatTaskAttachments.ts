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

export async function downloadTaskAttachments(contents: readonly ChatContentBlock[][], download: (mediaId: string) => Promise<BotGroupAttachment>) {
  const mediaIds = [...new Set(contents.flatMap(content => content.flatMap(block =>
    block.type === 'media' && block.mediaId ? [block.mediaId] : [])))];
  const downloads = await settleBounded(mediaIds.slice(0, BOT_GROUP_ATTACHMENTS_MAX), TURN_DOWNLOAD_CONCURRENCY, download);
  const attachments = downloads.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  return { attachments, downloadFailed: attachments.length < downloads.length, limitReached: downloads.length < mediaIds.length };
}
