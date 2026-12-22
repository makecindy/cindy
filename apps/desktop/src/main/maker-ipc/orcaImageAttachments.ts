import fs from 'node:fs';
import { resolveGhostAttachmentUrl } from '../mcp-integrations/ghostAttachmentResolve.js';
import { resolveOrcaImageAttachment } from './orcaImageAttachmentsCore.js';

export function resolveOrcaImageAttachmentInput(input: string) {
  const image = resolveOrcaImageAttachment(input, resolveGhostAttachmentUrl);
  if (!image) return null;
  try {
    return fs.statSync(image.absPath).isFile() ? image : null;
  } catch {
    return null;
  }
}
