import type { ChatReplyQuote } from '@cindy/maker-shared/chat-reply-quote';
import type { RemoteSerializedAttachment } from './types';
import { buildPendingSendItems, type MobilePendingSendItem } from './pendingSendItems';
import { buildOutboxItem, outboxDisplayItem } from './sessionOutbox';
import { replaceComposerTextRange, serializeComposerDocument, type ComposerDocument } from './composerDocument';
import type { PendingLocalAttachmentUpload } from './mobileLocalAttachmentUpload';
import { insertVoiceTranscriptDraftWithRange, type VoiceDraftSnapshot } from './voiceDraftText';

const NO_CLIENT_IDS: ReadonlySet<string> = new Set();

export function buildVoiceSendPreviewItem(input: {
  clientId: string;
  sessionId: string;
  sentAt: number;
  transcript: string;
  snapshot: VoiceDraftSnapshot & { initialDocument: ComposerDocument };
  attachments?: readonly RemoteSerializedAttachment[];
  attachmentPreviews?: Readonly<Record<string, string>>;
  pendingUploads?: readonly PendingLocalAttachmentUpload[];
  replyQuote?: ChatReplyQuote | null;
}): MobilePendingSendItem | null {
  const { snapshot, attachments = [], attachmentPreviews = {}, pendingUploads = [] } = input;
  const { draft, insertion } = insertVoiceTranscriptDraftWithRange(
    snapshot.initialDraft, input.transcript, snapshot.initialSelection,
  );
  if (!draft.trim()) return null;
  const document = insertion
    ? replaceComposerTextRange(snapshot.initialDocument, snapshot.initialSelection.start,
      snapshot.initialSelection.end, [{ type: 'text', text: insertion.text }])
    : snapshot.initialDocument;
  const serialized = serializeComposerDocument(document);
  const outboxItem = buildOutboxItem({
    clientId: input.clientId,
    sessionId: input.sessionId,
    text: serialized.text,
    quotesEncoded: serialized.quotesEncoded,
    pastedTextRanges: serialized.pastedTextRanges,
    slashCommandRanges: serialized.slashCommandRanges,
    ...(input.replyQuote ? { replyQuote: input.replyQuote } : {}),
    permissionModeAtSend: '',
    readyAttachments: attachments,
    readyPreviews: attachments.map((attachment) => attachmentPreviews[attachment.id] ?? null),
    claimedUploads: pendingUploads
      .filter((upload) => !upload.failed && !upload.uploaded)
      .map((upload) => ({
        localId: upload.localId, failed: false, kind: upload.kind, previewUri: upload.previewUri, name: upload.name,
      })),
  });
  return buildPendingSendItems({
    queue: [],
    settling: [],
    outbox: [{ ...outboxDisplayItem(outboxItem), sentAt: input.sentAt, canCancel: false }],
    hiddenClientIds: NO_CLIENT_IDS,
    sendingClientIds: NO_CLIENT_IDS,
    steeringClientIds: NO_CLIENT_IDS,
    editingClientId: null,
    presentationByClientId: new Map(),
  })[0] ?? null;
}

export function withVoiceSendPreview(
  items: readonly MobilePendingSendItem[],
  preview: MobilePendingSendItem | null,
): readonly MobilePendingSendItem[] {
  return !preview || items.some((item) => item.key === preview.key) ? items : [...items, preview];
}
