import {
  AttachmentCollectionContext,
  type AttachmentCollectionItem,
} from '@/components/chat/AttachmentCollection';
import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import { ImageGalleryContext, type GalleryImage } from '@/components/chat/ImageGalleryContext';
import { ImageLightbox } from '@/components/chat/ImageLightbox';
import type { MarkdownInlineAttachmentInfo } from '@/components/chat/MarkdownRenderer';
import { useChatSessionFile } from '@/components/chat/ChatSessionFileContext';
import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChatImageView } from '@/components/chat/ChatImageView';
import { ImageMissingPlaceholder } from '@/components/chat/ImageMissingPlaceholder';
import { openHtmlFileByPreference } from '@/components/chat/messageLinkActions';
import { isBrowserOpenablePath } from '../../../shared/browserOpenableExts';
import { TextLightbox } from '@/components/chat/lazyPreviewLightboxes';
import { UserAttachmentChip } from '@/components/chat/UserAttachmentChip';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { Spinner } from '@/components/ui/spinner';
import { Button } from '@/components/ui/button';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import {
  isSafetyDowngradedAttachment,
  saveChatAttachmentWithToasts,
} from '@/lib/chatAttachmentSave';
import { shouldOpenTextLightboxForOrigin } from '@/lib/filePreview';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import type { BotGroupAttachment } from '../../../shared/botGroupChat';
import {
  botGroupAttachmentRows,
  type BotGroupAttachmentRow,
  type BotGroupAttachmentSlot,
  type BotGroupPendingSlot,
} from './botGroupAttachments';

function buildAttachmentPreviewCollections(
  rows: readonly BotGroupAttachmentRow[],
  untitled: string,
  resolveAttachmentImage?: (attachment: BotGroupAttachment, url: string) => Promise<string>,
) {
  const slots = rows.flatMap((row) => (row.kind === 'picture' ? [row.slot] : row.slots));
  const gallery: GalleryImage[] = slots.flatMap((slot): GalleryImage[] => slot.kind === 'image' ? [{
    src: slot.url,
    galleryId: slot.attachment.id,
    resolveActionSource: resolveAttachmentImage && ((src) => resolveAttachmentImage(slot.attachment, src)),
  }] : []);
  const collection: AttachmentCollectionItem[] = slots.flatMap((slot): AttachmentCollectionItem[] =>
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
  return { slots, gallery, collection };
}

export function useBotGroupInlineAttachments({
  attachments,
  onRetryAttachment,
  resolveAttachmentPath,
  resolveAttachmentImage,
}: {
  attachments: readonly BotGroupAttachment[];
  onRetryAttachment?: (attachment: BotGroupAttachment) => void;
  resolveAttachmentPath?: (attachment: BotGroupAttachment, path: string) => Promise<string>;
  resolveAttachmentImage?: (attachment: BotGroupAttachment, url: string) => Promise<string>;
}) {
  const { t } = useTranslation();
  const sessionFileCtx = useChatSessionFile();
  const untitled = t('bots.groupChat.files.untitled');
  const triggerRef = useRef<HTMLElement | null>(null);
  const [preview, setPreview] = useState<
    | { kind: 'image'; src: string; filename: string; attachment: BotGroupAttachment }
    | { kind: 'text'; path: string; name: string }
    | null
  >(null);

  const rows = useMemo(() => botGroupAttachmentRows(attachments), [attachments]);
  const { slots, gallery, collection } = useMemo(
    () => buildAttachmentPreviewCollections(rows, untitled, resolveAttachmentImage),
    [rows, untitled, resolveAttachmentImage],
  );
  const slotById = useMemo(
    () => new Map(slots.map((slot) => [slot.attachment.id, slot])),
    [slots],
  );

  const resolveInlineAttachment = useCallback(
    (attachmentId: string): MarkdownInlineAttachmentInfo | null => {
      const slot = slotById.get(attachmentId);
      if (!slot) return null;
      return {
        name: slot.attachment.name || untitled,
        ...(slot.kind === 'pending' ? { state: slot.state } : {}),
      };
    },
    [slotById, untitled],
  );

  const openInlineAttachment = useCallback(
    (attachmentId: string, trigger: HTMLElement) => {
      const slot = slotById.get(attachmentId);
      if (!slot) return;
      triggerRef.current = trigger;
      if (slot.kind === 'pending') {
        if (slot.state === 'unavailable') onRetryAttachment?.(slot.attachment);
        return;
      }
      const name = slot.attachment.name || untitled;
      if (slot.kind === 'image') {
        setPreview({ kind: 'image', src: slot.url, filename: name, attachment: slot.attachment });
        return;
      }
      void (async () => {
        try {
          const resolvedPath = resolveAttachmentPath
            ? await resolveAttachmentPath(slot.attachment, slot.path)
            : slot.path;
          if (isSafetyDowngradedAttachment({ name, path: resolvedPath })) {
            await saveChatAttachmentWithToasts(sessionFileCtx, { name, path: resolvedPath });
            return;
          }
          if (isBrowserOpenablePath(name) && isBrowserOpenablePath(resolvedPath)) {
            await openHtmlFileByPreference('', resolvedPath, t, undefined, 'external');
            return;
          }
          if (await shouldOpenTextLightboxForOrigin(sessionFileCtx, resolvedPath)) {
            setPreview({ kind: 'text', path: resolvedPath, name });
          }
        } catch {
          toast.error(t('chat.markdownRenderer.openLinkFailed'));
        }
      })();
    },
    [onRetryAttachment, resolveAttachmentPath, sessionFileCtx, slotById, t, untitled],
  );

  const previewNode = preview ? (
    <AttachmentCollectionContext.Provider value={collection}>
      <ImageGalleryContext.Provider value={gallery}>
        {preview.kind === 'image' ? (
          <ImageLightbox
            src={preview.src}
            filename={preview.filename}
            resolveOpeningSource={resolveAttachmentImage
              ? () => resolveAttachmentImage(preview.attachment, preview.src)
              : undefined}
            enableGallery
            onClose={() => setPreview(null)}
          />
        ) : (
          <TextLightbox
            filePath={preview.path}
            fileName={preview.name}
            triggerRef={triggerRef}
            onClose={() => setPreview(null)}
          />
        )}
      </ImageGalleryContext.Provider>
    </AttachmentCollectionContext.Provider>
  ) : null;

  return {
    resolveInlineAttachment: attachments.length > 0 ? resolveInlineAttachment : undefined,
    openInlineAttachment: attachments.length > 0 ? openInlineAttachment : undefined,
    previewNode,
  };
}

function AttachmentReadTail({ compact = false }: { compact?: boolean }) {
  return (
    <span
      aria-hidden
      data-read-tail=""
      {...{ [SHARE_EXCLUDE_ATTR]: '' }}
      className={cn('h-5 shrink-0', compact ? 'w-4' : 'w-[22px]')}
    />
  );
}

export function BotGroupMessageAttachments({
  attachments,
  align,
  readTail = false,
  onRetryAttachment,
  resolveAttachmentPath,
  recoverAttachmentImage,
  resolveAttachmentImage,
}: {
  attachments: readonly BotGroupAttachment[];
  align: 'start' | 'end';
  readTail?: boolean;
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
        <PendingAttachmentChip
          key={slot.attachment.id}
          state={slot.state}
          name={name}
          onRetry={slot.state === 'unavailable' && onRetryAttachment ? () => onRetryAttachment(slot.attachment) : undefined}
        />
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
  const { gallery, collection } = buildAttachmentPreviewCollections(rows, untitled, resolveAttachmentImage);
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
          {rows.map((row, index) => {
            const showReadTail = readTail && index === rows.length - 1;
            return row.kind === 'picture' ? (
              <div
                key={`picture:${row.slot.attachment.id}`}
                className={cn(
                  'flex min-w-0 max-w-full flex-wrap items-end gap-y-2',
                  align === 'end' ? 'justify-end' : 'justify-start',
                )}
              >
                {renderSlot(row.slot)}
                {showReadTail ? <AttachmentReadTail /> : null}
              </div>
            ) : (
              <div
                key={`chips:${row.slots[0]!.attachment.id}`}
                className={cn(
                  'flex max-w-full flex-wrap items-end gap-1.5',
                  align === 'end' ? 'justify-end' : 'justify-start',
                )}
              >
                {row.slots.map(renderSlot)}
                {showReadTail ? <AttachmentReadTail compact /> : null}
              </div>
            );
          })}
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
  onRetry,
}: {
  state: BotGroupPendingSlot['state'];
  name: string;
  onRetry?: () => void;
}) {
  const { t } = useTranslation();
  const statusId = useId();
  const loading = state === 'loading';
  const status = t(loading ? 'bots.groupChat.files.loading' : 'bots.groupChat.files.unavailable');
  const chip = (
    <span
      id={statusId}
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
  if (!onRetry) return chip;
  return (
    <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      {chip}
      <Button
        {...{ [SHARE_EXCLUDE_ATTR]: '' }}
        type="button"
        variant="secondary"
        size="sm"
        aria-describedby={statusId}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
        }}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onRetry();
        }}
      >
        {t('commonUi.retry')}
      </Button>
    </span>
  );
}
