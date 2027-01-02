import { parseBase64DataUrl } from '@cindy/maker-shared';
import { formatRemoteError } from '@/device-link/remoteStatus';
import {
  composerDocumentHasContent,
  composerDocumentsEqual,
  normalizeComposerDocument,
  type ComposerDocument,
} from '@/session/composerDocument';
import { i18n } from '@/i18n';
import {
  buildMobileRemoteFileAttachment,
  extractRemoteFileExt,
} from '@/session/attachments';
import type { NormalizedAttachment } from '@/session/messageNormalize';
import type { RewindPreviewPayload } from '@/session/rewindPreview';
import type { RemoteSerializedAttachment } from '@/session/types';

export type MessageEditRollbackHint =
  | { kind: 'files'; count: number }
  | { kind: 'conversation-only' }
  | null;

export function buildMessageEditAttachments(
  attachments: readonly NormalizedAttachment[] | undefined,
  idPrefix: string,
): RemoteSerializedAttachment[] {
  const result: RemoteSerializedAttachment[] = [];
  (attachments ?? []).forEach((attachment, index) => {
    const id = `${idPrefix}:${index}`;
    if (attachment.kind === 'file') {
      const file = attachment.path ? buildMobileRemoteFileAttachment(attachment.path, { id }) : null;
      if (file) result.push({ ...file, name: attachment.name || file.name });
      return;
    }
    const uri = attachment.uri;
    if (!uri) return;
    const mimeType = attachment.mimeType ?? 'image/png';
    const ext = extractRemoteFileExt(attachment.name) || imageExtForMime(mimeType);
    const base64 = readDataUriBase64(uri);
    result.push({
      id,
      name: attachment.name,
      originalName: attachment.name,
      path: base64 !== null ? `clipboard://message-edit-${index + 1}` : uri,
      ext,
      size: 0,
      category: 'image',
      mimeType,
      ...(base64 !== null ? { base64 } : { url: uri }),
      ...(attachment.sha256 ? { sha256: attachment.sha256 } : {}),
    });
  });
  return result;
}

export const MESSAGE_EDIT_RUNNING_RETRY = { attempts: 20, delayMs: 750 } as const;
export const MESSAGE_EDIT_STOP_OPTIONS = { keepQueue: true, pauseQueue: true, stopTrigger: 'edit-message' } as const;

export async function commitMessageEditRewind<T>(input: {
  rewindCommit: (opts: { requireLatestUser: true; allowFileRestore?: false }) => Promise<T>;
  allowFileRestore?: false;
  requestStop?: () => Promise<unknown>;
  hasPendingInput?: () => boolean;
  stillCurrent?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  attempts?: number;
  delayMs?: number;
}): Promise<T | null> {
  const attempts = input.attempts ?? MESSAGE_EDIT_RUNNING_RETRY.attempts;
  const delayMs = input.delayMs ?? MESSAGE_EDIT_RUNNING_RETRY.delayMs;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const opts = {
    requireLatestUser: true as const,
    ...(input.allowFileRestore === false ? { allowFileRestore: false as const } : {}),
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return await input.rewindCommit(opts);
    } catch (err) {
      if (!isMessageEditErrorCode(err, 'SESSION_RUNNING') || attempt >= attempts) throw err;
      if (input.stillCurrent && !input.stillCurrent()) throw err;
      if (attempt === 0) {
        void input.requestStop?.().catch(() => undefined);
      }
      await sleep(delayMs);
      if (input.stillCurrent && !input.stillCurrent()) throw err;
      if (input.hasPendingInput?.()) return null;
    }
  }
}

export function messageEditRollbackHint(preview: RewindPreviewPayload | null | undefined): MessageEditRollbackHint {
  if (!preview?.canRewind) return null;
  const count = preview.filesChanged?.length ?? 0;
  if (count > 0) return { kind: 'files', count };
  return preview.conversationOnly ? { kind: 'conversation-only' } : null;
}

export function messageEditErrorText(err: unknown): string | null {
  if (isMessageEditErrorCode(err, 'SESSION_RUNNING')) return i18n.t('session.messageEdit.stopTimeout');
  if (isMessageEditErrorCode(err, 'REWIND_TARGET_NOT_LATEST') || isMessageEditErrorCode(err, 'EDIT_NOT_LAST_MESSAGE')) {
    return i18n.t('session.messageEdit.notLast');
  }
  if (isMessageEditErrorCode(err, 'NO_PRIOR_ASSISTANT')) return i18n.t('session.messageEdit.noPriorAssistant');
  return null;
}

function isMessageEditErrorCode(err: unknown, code: string): boolean {
  const own = (err as { code?: unknown } | null)?.code;
  if (own === code) return true;
  return formatRemoteError(err).includes(code);
}

function readDataUriBase64(uri: string): string | null {
  return parseBase64DataUrl(uri, /^data:[^;,]+;base64$/, {
    allowEmpty: true,
    allowLineTerminators: true,
  })?.payload ?? null;
}

function imageExtForMime(mimeType: string): string {
  if (mimeType === 'image/jpeg') return '.jpg';
  if (mimeType === 'image/gif') return '.gif';
  if (mimeType === 'image/webp') return '.webp';
  return '.png';
}

export function mergeMessageEditDraft(input: {
  stored: ComposerDocument | null;
  stash: ComposerDocument;
  replacement: ComposerDocument | null;
}): ComposerDocument {
  const stored = input.stored
    && !composerDocumentsEqual(input.stored, input.stash)
    && (!input.replacement || !composerDocumentsEqual(input.stored, input.replacement))
    ? input.stored : null;
  const nodes: ComposerDocument['nodes'] = [];
  for (const part of [input.replacement, stored, input.stash]) {
    if (!part || !composerDocumentHasContent(part)) continue;
    if (nodes.length > 0) nodes.push({ type: 'text', text: '\n\n' });
    nodes.push(...part.nodes);
  }
  return normalizeComposerDocument({ version: 1, nodes });
}
