import {
  AttachmentCollectionContext,
  type AttachmentCollectionItem,
} from '@/components/chat/AttachmentCollection';
import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import { ImageGalleryContext, type GalleryImage } from '@/components/chat/ImageGalleryContext';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChatImageView } from '@/components/chat/ChatImageView';
import { ImageMissingPlaceholder } from '@/components/chat/ImageMissingPlaceholder';
import { openHtmlFileByPreference } from '@/components/chat/messageLinkActions';
import { isBrowserOpenablePath } from '../../../shared/browserOpenableExts';
import { TextLightbox } from '@/components/chat/lazyPreviewLightboxes';
import { UserAttachmentChip } from '@/components/chat/UserAttachmentChip';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import type { BotGroupAttachment } from '../../../shared/botGroupChat';
import {
  botGroupAttachmentRows,
  type BotGroupAttachmentSlot,
  type BotGroupPendingSlot,
} from './botGroupAttachments';

export function BotGroupMessageAttachments({
  attachments,
  align,
  onRetryAttachment,
  resolveAttachmentPath,
  recoverAttachmentImage,
  resolveAttachmentImage,
}: {
  attachments: readonly BotGroupAttachment[];
  align: 'start' | 'end';
  onRetryAttachment?: (attachment: BotGroupAttachment) => void;
  resolveAttachmentPath?: (attachment: BotGroupAttachment, path: string) => Promise<string>;
  recoverAttachmentImage?: (attachment: BotGroupAttachment) => Promise<boolean>;
  resolveAttachmentImage?: (attachment: BotGroupAttachment, url: string) => Promise<string>;
}) {
  const { t } = useTranslation();
  const [textPreview, setTextPreview] = useState<{ path: string; name: string } | null>(null);
  const chipRef = useRef<HTMLElement | null>(null);
  const rows = botGroupAttachmentRows(attachments);
  if (rows.length === 0) return null;
  const untitled = t('bots.groupChat.files.untitled');
  const renderSlot = (slot: BotGroupAttachmentSlot) => {
    const name = slot.attachment.name || untitled;
    if (slot.kind === 'image') {
      return (
        <ChatImageView
          key={slot.attachment.id}
          itemId={slot.attachment.id}
          src={slot.url}
          filename={name}
          variant="user-attached"
          recoverImage={slot.url.startsWith('xdt-file://local/') && recoverAttachmentImage
            ? () => recoverAttachmentImage(slot.attachment) : undefined}
          resolveImage={resolveAttachmentImage && (() => resolveAttachmentImage(slot.attachment, slot.url))}
        />
      );
    }
    if (slot.kind === 'pending') {
      return slot.image ? (
        <ImageMissingPlaceholder
          key={slot.attachment.id}
          filename={name}
          status={slot.state}
          onRetry={slot.state === 'unavailable' && onRetryAttachment ? () => onRetryAttachment(slot.attachment) : undefined}
          className="w-[280px] max-w-full"
        />
      ) : (
        <PendingAttachmentChip key={slot.attachment.id} state={slot.state} name={name} />
      );
    }
    return (
      <UserAttachmentChip
        key={slot.attachment.id}
        file={{ name, path: slot.path }}
        resolvePath={resolveAttachmentPath && (() => resolveAttachmentPath(slot.attachment, slot.path))}
        onOpenTextPreview={(chip, path) => {
          if (isBrowserOpenablePath(name) && isBrowserOpenablePath(path)) {
            void openHtmlFileByPreference('', path, t, undefined, 'external');
            return;
          }
          chipRef.current = chip;
          setTextPreview({ path, name });
        }}
      />
    );
  };
  const gallery = rows
    .flatMap((row) => (row.kind === 'picture' ? [row.slot] : row.slots))
    .flatMap((slot): GalleryImage[] => slot.kind === 'image' ? [{
      src: slot.url,
      galleryId: slot.attachment.id,
      resolveActionSource: resolveAttachmentImage && ((src) => resolveAttachmentImage(slot.attachment, src)),
    }] : []);
  const collection: AttachmentCollectionItem[] = rows
    .flatMap((row) => (row.kind === 'picture' ? [row.slot] : row.slots))
    .flatMap((slot): AttachmentCollectionItem[] =>
      slot.kind === 'pending'
        ? []
        : [
            {
              id: slot.attachment.id,
              name: slot.attachment.name || untitled,
              source: slot.kind === 'image' ? slot.url : slot.path,
              kind:
                slot.kind === 'image'
                  ? 'image'
                  : attachmentPreviewKind(slot.attachment.name || slot.path),
              media: slot.kind === 'image',
            },
          ],
    );
  return (
    <AttachmentCollectionContext.Provider value={collection}>
      <ImageGalleryContext.Provider value={gallery}>
        <div
          data-testid="bot-group-message-attachments"
          className={cn(
            'flex min-w-0 max-w-full flex-col gap-2',
            align === 'end' ? 'items-end' : 'items-start',
          )}
        >
          {rows.map((row) =>
            row.kind === 'picture' ? (
              renderSlot(row.slot)
            ) : (
              <div
                key={`chips:${row.slots[0]!.attachment.id}`}
                className={cn(
                  'flex max-w-full flex-wrap items-end gap-1.5',
                  align === 'end' ? 'justify-end' : 'justify-start',
                )}
              >
                {row.slots.map(renderSlot)}
              </div>
            ),
          )}
          {textPreview ? (
            <TextLightbox
              filePath={textPreview.path}
              fileName={textPreview.name}
              triggerRef={chipRef}
              onClose={() => setTextPreview(null)}
            />
          ) : null}
        </div>
      </ImageGalleryContext.Provider>
    </AttachmentCollectionContext.Provider>
  );
}

function PendingAttachmentChip({
  state,
  name,
}: {
  state: BotGroupPendingSlot['state'];
  name: string;
}) {
  const { t } = useTranslation();
  const loading = state === 'loading';
  const status = t(loading ? 'bots.groupChat.files.loading' : 'bots.groupChat.files.unavailable');
  return (
    <span
      role="status"
      aria-label={`${name}, ${status}`}
      title={`${name}, ${status}`}
      data-state={state}
      className={cn(
        'inline-flex h-7 min-w-0 max-w-[min(280px,100%)] items-center gap-1.5 px-2.5 py-1.5',
        'rounded-full border border-dashed border-[var(--msg-user-border)] bg-[var(--surface-chip)]',
        'text-13 font-medium text-[var(--text-secondary)]',
      )}
    >
      {loading ? (
        <Spinner size={14} aria-hidden="true" className="shrink-0" />
      ) : (
        <FileTypeIcon name={name} size={14} className="shrink-0" />
      )}
      <span className="min-w-0 shrink-[3] truncate">{name}</span>
      <span aria-hidden="true" className="min-w-0 truncate font-normal text-[var(--text-tertiary)]">
        {status}
      </span>
    </span>
  );
}
