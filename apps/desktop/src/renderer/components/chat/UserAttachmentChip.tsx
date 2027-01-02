import { useRef, useState } from 'react';
import { useRemoteMediaUrl } from '@/hooks/useRemoteMediaUrl';
import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { FileTypeIcon } from '@/components/ui/file-type-icon';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { shouldOpenTextLightboxForOrigin } from '@/lib/filePreview';
import {
  isSafetyDowngradedAttachment,
  saveChatAttachmentWithToasts,
} from '@/lib/chatAttachmentSave';
import { isBrowserOpenablePath } from '../../../shared/browserOpenableExts';
import { useChatSessionFile } from './ChatSessionFileContext';
import { useFileChipContextMenu } from './useFileChipContextMenu';
import { activateInlineLinkFromKeyboard, linkMenuPosition } from './linkInteraction';

export function UserAttachmentChip({
  file,
  onOpenTextPreview,
  resolvePath,
}: {
  file: { name: string; path: string; url?: string };
  onOpenTextPreview: (chip: HTMLElement, path: string) => void;
  resolvePath?: () => Promise<string>;
}) {
  const { t } = useTranslation();
  const sessionFileCtx = useChatSessionFile();
  const downloadOnly = isSafetyDowngradedAttachment(file);
  const voiceNoteUrl =
    !downloadOnly && file.name === 'voice-note.wav' && /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.wav$/.test(file.url ?? '')
      ? file.url
      : undefined;
  const audioUrl = useRemoteMediaUrl(voiceNoteUrl ?? '', sessionFileCtx.sessionId);
  const getPath = resolvePath ?? (() => file.path);
  const openPreview = async (chip: HTMLElement) => {
    const path = await getPath();
    if (await shouldOpenTextLightboxForOrigin(sessionFileCtx, path)) onOpenTextPreview(chip, path);
  };
  const save = async () => {
    try {
      await saveChatAttachmentWithToasts(sessionFileCtx, { ...file, path: await getPath() });
    } catch {
      toast.error(t('chat.userMessage.attachmentSaveFailed'));
    }
  };
  const ctxMenu = useFileChipContextMenu({
    fileName: file.name,
    getAbsPath: getPath,
    location: !resolvePath && file.path.trim() ? { absPath: file.path } : undefined,
    canOpenInBrowser: isBrowserOpenablePath(file.path),
  });
  const [saveMenuPos, setSaveMenuPos] = useState<{ x: number; y: number } | null>(null);
  const saveMenuTriggerRef = useRef<HTMLButtonElement | null>(null);

  if (voiceNoteUrl) {
    return (
      <audio
        aria-label={t('desktopCat.voice')}
        controls
        preload="metadata"
        src={audioUrl}
        style={{ maxWidth: '100%', height: 36 }}
      />
    );
  }

  const saveOnlyMenu = (
    <DropdownMenu
      open={saveMenuPos !== null}
      onOpenChange={(open) => {
        if (!open) setSaveMenuPos(null);
      }}
    >
      <DropdownMenuFixedAnchor x={saveMenuPos?.x ?? 0} y={saveMenuPos?.y ?? 0} />
      <DropdownMenuContent
        align="start"
        sideOffset={2}
        onClick={(e) => e.stopPropagation()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (saveMenuTriggerRef.current?.isConnected) {
            saveMenuTriggerRef.current.focus({ preventScroll: true });
          }
        }}
      >
        <DropdownMenuItem
          onClick={() => {
            setSaveMenuPos(null);
            void save();
          }}
        >
          <Download className="mr-2 h-4 w-4" />
          {t('chat.media.saveAs')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <>
      <button
        type="button"
        title={file.name}
        aria-label={
          downloadOnly ? t('chat.userMessage.saveAttachmentAs', { name: file.name }) : undefined
        }
        onKeyDown={activateInlineLinkFromKeyboard}
        onClick={async (e) => {
          if (downloadOnly) {
            await save();
            return;
          }
          const chip = e.currentTarget;
          ctxMenu.onActivate(e, () => openPreview(chip));
        }}
        onAuxClick={(event) => {
          if (event.button !== 1 || downloadOnly) return;
          const chip = event.currentTarget;
          ctxMenu.onActivate(event, () => openPreview(chip));
        }}
        onContextMenu={(e) => {
          if (downloadOnly) {
            e.preventDefault();
            e.stopPropagation();
            saveMenuTriggerRef.current = e.currentTarget;
            setSaveMenuPos(linkMenuPosition(e));
            return;
          }
          ctxMenu.onContextMenu(e);
        }}
        className={cn(
          'inline-flex items-center gap-1.5',
          'h-7 px-2.5 py-1.5',
          'rounded-full',
          'bg-[var(--msg-user-bg)]',
          'border border-[var(--msg-user-border)]',
          'text-13 font-medium',
          'text-[var(--msg-user-text)]',
          'hover:bg-[var(--cmd-palette-item-hover)]',
          'transition-colors cursor-pointer',
          'min-w-0 max-w-[min(280px,100%)]',
        )}
      >
        {downloadOnly ? (
          <Download size={14} className="shrink-0 text-[var(--msg-user-text)]" />
        ) : (
          <FileTypeIcon name={file.name} size={14} className="shrink-0 text-[var(--msg-user-text)]" />
        )}
        <span className="truncate">{file.name}</span>
      </button>
      {downloadOnly ? saveOnlyMenu : ctxMenu.menu}
    </>
  );
}
