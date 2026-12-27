import type { ComposerDraftAttachment } from '@cindy/device-link';

const MAX_DOWNLOADED_DRAFT_IMAGES = 1000;
const downloaded = new Set<string>();

const keyOf = (id: unknown, url: unknown) => JSON.stringify([id, url]);

export function noteDownloadedDraftImages(attachments: readonly (ComposerDraftAttachment | undefined)[] | undefined): void {
  for (const attachment of attachments ?? []) {
    if (!attachment?.sourceDeviceId || !attachment.mediaUrl || attachment.category !== 'image') continue;
    const key = keyOf(attachment.id, attachment.mediaUrl);
    downloaded.delete(key);
    downloaded.add(key);
    if (downloaded.size > MAX_DOWNLOADED_DRAFT_IMAGES) downloaded.delete(downloaded.values().next().value!);
  }
}

export function isDownloadedDraftImage(id: unknown, url: unknown): boolean {
  return downloaded.has(keyOf(id, url));
}
