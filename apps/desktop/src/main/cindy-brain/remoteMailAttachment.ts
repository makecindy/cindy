import path from 'node:path';
import { buildLegacyAttachmentOssRef } from '@cindy/device-link';
import { parseMailAttachmentUpload, type MailAttachmentUpload } from './mailAttachmentUpload.js';

export const REMOTE_MAIL_ATTACHMENT_MAX_BYTES = 16 * 1024 * 1024;

export interface RemoteMailAttachmentDeps {
  pick(): Promise<string | null>;
  upload(file: string, options: { contentType: string; maxBytes: number }): Promise<{ key: string; size: number; contentType: string; sha256: string }>;
  mimeOf(ext: string): string;
}

export async function uploadRemoteMailAttachment(deps: RemoteMailAttachmentDeps): Promise<{ attachment: MailAttachmentUpload | null }> {
  const file = await deps.pick();
  if (!file) return { attachment: null };
  const name = path.basename(file);
  const uploaded = await deps.upload(file, {
    contentType: deps.mimeOf(path.extname(file).slice(1).toLowerCase()),
    maxBytes: REMOTE_MAIL_ATTACHMENT_MAX_BYTES,
  });
  const attachment = parseMailAttachmentUpload({
    url: buildLegacyAttachmentOssRef({ ossKey: uploaded.key, mimeType: uploaded.contentType, originalName: name, size: uploaded.size, sha256: uploaded.sha256 }),
    name,
  });
  if (!attachment) throw new Error('MAIL_ATTACHMENT_INVALID');
  return { attachment };
}
