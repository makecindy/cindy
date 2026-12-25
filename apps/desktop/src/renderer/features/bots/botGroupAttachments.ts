import type { JSONContent } from '@tiptap/core';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { materializeAnnotatedAttachmentsForSend } from '@/lib/annotationBurnIn';
import { base64ToUint8Array } from '@/lib/fileTypeInference';
import { createLogger } from '@/lib/logger';
import { serializeAttachedFiles } from '@/lib/messageAttachmentPayload';
import { categorizeFile, extractExt, type AttachedFile } from '@/lib/fileTypes';
import type { BotGroupAttachment, BotGroupAttachmentInput, BotGroupMessageView } from '../../../shared/botGroupChat';

const log = createLogger('BotGroupAttachments');

export class BotGroupAttachmentPrepareError extends Error {
  constructor(readonly retryable: boolean) {
    super('Clipboard image unavailable');
  }
}

export function isVirtualClipboardPath(pathValue: string | null | undefined): boolean {
  return Boolean(pathValue && pathValue.startsWith('clipboard://'));
}

export async function prepareBotGroupAttachmentsForSend(
  files: readonly AttachedFile[],
  attachmentScope: string,
): Promise<AttachedFile[]> {
  const owner = getDataOwnerGeneration();
  const prepared = (await materializeAnnotatedAttachmentsForSend(files, attachmentScope, {
    burnFailure: 'abort',
  })) ?? [];
  for (const [index, file] of prepared.entries()) {
    if (file.category !== 'image' || file.url || !isVirtualClipboardPath(file.path)) continue;
    let buffer: Uint8Array;
    try {
      buffer = base64ToUint8Array(file.base64 ?? '');
    } catch {
      throw new BotGroupAttachmentPrepareError(false);
    }
    if (!buffer.byteLength) throw new BotGroupAttachmentPrepareError(false);
    if (!isDataOwnerGenerationCurrent(owner)) throw new BotGroupAttachmentPrepareError(false);
    try {
      const cached = await window.electronAPI.cacheImageFromBuffer({
        sessionId: attachmentScope,
        buffer,
        mimeType: file.mimeType || 'image/png',
        suggestedName: file.originalName ?? file.name,
      });
      if (!cached?.url) throw new Error('Missing cached image URL');
      prepared[index] = { ...file, url: cached.url, base64: undefined, size: buffer.byteLength };
    } catch {
      log.warn('stage=prepare-clipboard-image code=CACHE_FAILED');
      throw new BotGroupAttachmentPrepareError(true);
    }
  }
  return prepared;
}

export function botGroupAttachmentScope(groupId: string): string {
  return `bot-group:${groupId}`;
}

export function botGroupThreadDraftKey(groupId: string, rootId: string): string {
  return `${botGroupAttachmentScope(groupId)}:thread:${rootId}`;
}

export function botGroupDraftDoc(text: string): JSONContent {
  return {
    type: 'doc',
    content: text.split('\n').map((line) => (line ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph' })),
  };
}

export function botGroupDraftText(doc: JSONContent | null | undefined): string {
  if (!doc) return '';
  const textOf = (node: JSONContent): string =>
    node.type === 'text' ? node.text ?? '' : node.type === 'hardBreak' ? '\n' : (node.content ?? []).map(textOf).join('');
  return (doc.content ?? []).map(textOf).join('\n');
}

export function botGroupAttachmentPreview(file: AttachedFile): BotGroupAttachment {
  return {
    id: file.id,
    name: file.name,
    category: file.category,
    mimeType: file.mimeType,
    size: file.size,
    url: file.url ?? null,
    path: file.path && !isVirtualClipboardPath(file.path) ? file.path : null,
  };
}

export function toBotGroupAttachmentInputs(files: readonly AttachedFile[]): BotGroupAttachmentInput[] {
  return (serializeAttachedFiles(files) ?? []).map((file) => ({
    id: file.id,
    name: file.name,
    path: file.path,
    ext: file.ext,
    size: file.size,
    category: file.category,
    mimeType: file.mimeType,
    ...(file.url ? { url: file.url } : {}),
    ...(file.originalName ? { originalName: file.originalName } : {}),
    ...(file.annotated ? { annotated: true } : {}),
  }));
}

export function botGroupAttachmentSignature(files: readonly AttachedFile[]): string {
  return JSON.stringify(
    files.map((file) => [file.id, file.url ?? file.path, file.annotationStrokes ?? null]),
  );
}

export interface BotGroupPendingSlot {
  kind: 'pending';
  attachment: BotGroupAttachment;
  state: NonNullable<BotGroupAttachment['state']>;
  image: boolean;
}
export type BotGroupAttachmentSlot =
  | { kind: 'image'; attachment: BotGroupAttachment; url: string }
  | { kind: 'file'; attachment: BotGroupAttachment; path: string }
  | BotGroupPendingSlot;
export type BotGroupAttachmentRow =
  | { kind: 'picture'; slot: BotGroupAttachmentSlot }
  | { kind: 'chips'; slots: BotGroupAttachmentSlot[] };

export function botGroupAttachmentRows(attachments: readonly BotGroupAttachment[]): BotGroupAttachmentRow[] {
  const rows: BotGroupAttachmentRow[] = [];
  for (const attachment of attachments) {
    const { url, path } = attachment;
    const realPath = path && !isVirtualClipboardPath(path) ? path : null;
    const slot: BotGroupAttachmentSlot = !attachment.state && attachment.category === 'image' && url
      ? { kind: 'image', attachment, url }
      : !attachment.state && realPath
        ? { kind: 'file', attachment, path: realPath }
        : { kind: 'pending', attachment, state: attachment.state ?? 'unavailable',
            image: attachment.category === 'image' || categorizeFile(extractExt(attachment.name)) === 'image' };
    const picture = slot.kind === 'image' || (slot.kind === 'pending' && slot.image);
    const last = rows.at(-1);
    if (picture) rows.push({ kind: 'picture', slot });
    else if (last?.kind === 'chips') last.slots.push(slot);
    else rows.push({ kind: 'chips', slots: [slot] });
  }
  return rows;
}

export async function refreshPendingBotGroupAttachments(
  loaded: readonly BotGroupMessageView[],
  latestFrom: number,
  readBefore: (before: number) => Promise<readonly BotGroupMessageView[] | null>,
): Promise<BotGroupMessageView[] | null> {
  const notHere = (message: BotGroupMessageView) =>
    message.sequence < latestFrom && message.attachments.some((attachment) => attachment.state !== undefined);
  let pending = loaded.filter(notHere).map((message) => message.sequence).sort((a, b) => b - a);
  if (pending.length === 0) return null;
  const bySequence = new Map(loaded.map((message) => [message.sequence, message]));
  while (pending.length > 0) {
    const newest = pending[0]!;
    const page = await readBefore(newest + 1);
    if (!page || page.length === 0) break;
    for (const message of page) if (bySequence.has(message.sequence)) bySequence.set(message.sequence, message);
    const oldest = Math.min(...page.map((message) => message.sequence));
    pending = pending.filter((sequence) => sequence < Math.min(oldest, newest));
  }
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}
