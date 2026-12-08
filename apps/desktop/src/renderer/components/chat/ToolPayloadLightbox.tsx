import { PREVIEW_PANEL_CLASS, PREVIEW_PANEL_STYLE, PreviewHeader, PreviewButton, PreviewScrim } from './PreviewChrome';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';

import {
  CHAT_LIGHTBOX_ICON_BUTTON_CLASS,
  CHAT_FOCUS_CLASS,
  CHAT_COMPACT_CODE_CLASS,
  CHAT_CODE_SURFACE_CLASS,
} from './chatChrome';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Download, FileText, Folder, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { isLightboxCovered, useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { cn, basename } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { Tooltip } from '@/components/ui/tooltip';
import { FileTypeIcon } from '@/components/ui/file-type-icon';

import { DiffView } from './DiffView';
import { MarkdownDiffBlock } from './MarkdownDiffBlock';
import type { DiffDetails } from '@/lib/agent-actions/diffStats';
import { isRemoteFileOrigin } from '@/lib/sessionFileOrigin';
import { resolveToolFilePath } from '@/lib/localPathResolver';
import { downloadRemoteChatEntry } from '@/lib/remoteFileOpen';
import { useChatSessionFile } from './ChatSessionFileContext';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

export type ToolDiffSegment =
  | {
      key: string;
      oldString: string;
      newString: string;
      label?: string;
      analysis?: DiffDetails;
    }
  | {
      key: string;
      rawDiff: string;
      label?: string;
    };

export interface ToolDiffFile {
  key: string;
  filePath: string;
  diffs: ToolDiffSegment[];
  copyDiffs?: ToolDiffSegment[];
  omittedDiffCount?: number;
}

export type ToolPayloadMode =
  | {
      kind: 'diff';
      files: ToolDiffFile[];
    }
  | {
      kind: 'json';
      title: string;
      toolInput: unknown;
      toolResult?: string;
    }
  | {
      kind: 'text';
      title: string;
      text: string;
    };

export interface ToolPayloadTextEditConfig {
  cancelLabel: string;
  saveLabel: string;
  onSave: (text: string) => void;
}

interface ToolPayloadLightboxProps {
  payload: ToolPayloadMode;
  triggerRef?: React.RefObject<HTMLElement | null>;
  textEdit?: ToolPayloadTextEditConfig;
  onClose: () => void;
}

export function ToolPayloadLightbox({
  payload,
  triggerRef,
  textEdit,
  onClose,
}: ToolPayloadLightboxProps) {
  const { t } = useTranslation();
  const fileCtx = useChatSessionFile();
  const [phase, setPhase] = useState<'opening' | 'visible' | 'closing'>('opening');
  const isVisible = phase === 'visible';
  const [draftText, setDraftText] = useState(() => (payload.kind === 'text' ? payload.text : ''));
  const isClosingRef = useRef(false);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  useLightboxLayerPresence();
  const isEditingText = payload.kind === 'text' && textEdit !== undefined;
  const diffFiles = payload.kind === 'diff' ? payload.files : [];
  const singleDiffFile = diffFiles.length === 1 ? diffFiles[0] : null;

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    setPhase('closing');
    setTimeout(() => {
      const trigger = triggerRef?.current;
      if (trigger && document.contains(trigger)) {
        try {
          trigger.focus({ preventScroll: true });
        } catch {
        }
      }
      onClose();
    }, 200);
  }, [onClose, triggerRef]);

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      if (!isClosingRef.current) setPhase('visible');
    });
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => {
    if (payload.kind !== 'text') return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus({ preventScroll: true });
    const caretPosition = isEditingText ? textarea.value.length : 0;
    textarea.setSelectionRange(caretPosition, caretPosition);
  }, [isEditingText, payload.kind]);

  useEffect(() => {
    if (payload.kind !== 'text') return;
    const handler = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'a' || event.altKey || event.shiftKey) return;
      const isMac = window.electronAPI?.platform === 'darwin';
      const primaryModifier = isMac ? event.metaKey : event.ctrlKey;
      const secondaryModifier = isMac ? event.ctrlKey : event.metaKey;
      if (!primaryModifier || secondaryModifier || event.isComposing) return;

      const textarea = textareaRef.current;
      if (!textarea) return;
      event.preventDefault();
      event.stopPropagation();
      textarea.focus({ preventScroll: true });
      textarea.select();
    };
    document.addEventListener('keydown', handler, true);
    return () => document.removeEventListener('keydown', handler, true);
  }, [payload.kind]);

  const handleSaveText = useCallback(() => {
    if (!textEdit || payload.kind !== 'text') return;
    textEdit.onSave(draftText);
    handleClose();
  }, [draftText, handleClose, payload.kind, textEdit]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (isClosingRef.current || e.key !== 'Escape' || e.defaultPrevented || e.repeat || e.isComposing || e.keyCode === 229) return;
      const overlay = overlayRef.current;
      if (overlay && isLightboxCovered(overlay)) return;
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [handleClose]);

  useEffect(() => {
    const container = document.querySelector('[data-scroll-container]') as HTMLElement | null;
    if (container) container.style.overflowY = 'hidden';
    return () => {
      if (container) container.style.overflowY = '';
    };
  }, []);

  const displayName =
    payload.kind === 'diff'
      ? singleDiffFile
        ? basename(singleDiffFile.filePath)
        : t('chat.agentActionRow.fileChange.files', { count: diffFiles.length })
      : payload.title;
  const fullTitle =
    payload.kind === 'diff' ? diffFiles.map((file) => file.filePath).join('\n') : payload.title;

  async function copyTitle() {
    try {
      await navigator.clipboard.writeText(fullTitle);
      toast.success(
        payload.kind === 'diff' ? t('chat.lightbox.pathCopied') : t('chat.lightbox.copied'),
      );
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  async function copyContent() {
    try {
      let text = '';
      if (payload.kind === 'diff') {
        text = payload.files
          .map((file) => {
            const fileHead = payload.files.length > 1 ? `--- ${file.filePath} ---\n` : '';
            const copiedDiffs = file.copyDiffs ?? file.diffs;
            const body = copiedDiffs
              .map((diff, index) => {
                const diffHead =
                  copiedDiffs.length > 1
                    ? `--- ${diff.label ?? `Edit ${index + 1}/${copiedDiffs.length}`} ---\n`
                    : '';
                if ('rawDiff' in diff) return `${diffHead}${diff.rawDiff}`;
                return `${diffHead}--- old\n${diff.oldString}\n+++ new\n${diff.newString}`;
              })
              .join('\n\n');
            return `${fileHead}${body}`;
          })
          .join('\n\n');
      } else if (payload.kind === 'text') {
        text = isEditingText ? draftText : payload.text;
      } else {
        const inp = JSON.stringify(payload.toolInput, null, 2);
        text = payload.toolResult ? `Input:\n${inp}\n\nResult:\n${payload.toolResult}` : inp;
      }
      await navigator.clipboard.writeText(text);
      toast.success(t('chat.lightbox.contentCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  const remoteFile = isRemoteFileOrigin(fileCtx.origin);
  const revealLabel = remoteFile
    ? t('chat.remoteFile.downloadToLocal')
    : t('chat.lightbox.openInExplorer');

  async function showInFolder() {
    if (payload.kind !== 'diff' || payload.files.length !== 1) return;
    const filePath = resolveToolFilePath(payload.files[0].filePath, fileCtx.workingDir);
    if (isRemoteFileOrigin(fileCtx.origin)) {
      await downloadRemoteChatEntry(fileCtx.origin, fileCtx.workingDir, filePath);
      return;
    }
    const res = await window.electronAPI.showItemInFolder({ filePath });
    if (!res.success) {
      toast.error(res.error || t('chat.media.openFolderFailed'));
    }
  }

  const overlay = (
    <div
      ref={overlayRef}
      data-tool-payload-lightbox-overlay
      data-lightbox-layer
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: Z_INDEX_LAYERS.fullscreen,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        transition: 'opacity 200ms ease',
        opacity: isVisible ? 1 : 0,
        cursor: 'default',
      }}
    >
      <PreviewScrim closing={phase === 'closing'} onClose={handleClose} zIndex={0} />
      <div
        data-tool-payload-lightbox-card
        className={cn('cursor-auto flex flex-col pt-16', PREVIEW_PANEL_CLASS)}
        style={{ ...PREVIEW_PANEL_STYLE, zIndex: 1 }}
      >
        <PreviewHeader
          name={displayName}
          onClose={handleClose}
          actions={
            <PreviewButton label={t('chat.lightbox.copyContent')} onClick={copyContent}>
              <Copy className="h-4 w-4" />
            </PreviewButton>
          }
          menu={
            <>
              <DropdownMenuItem onClick={copyTitle}>
              {payload.kind === 'diff'
                ? t('chat.lightbox.clickToCopyPath')
                : t('chat.lightbox.clickToCopy')}
            </DropdownMenuItem>
            {payload.kind === 'diff' && singleDiffFile ? (
                <DropdownMenuItem onClick={showInFolder}>{revealLabel}</DropdownMenuItem>
              ) : null}
            </>
          }
        />

        <div
          className={cn(
            'flex-1 px-5 py-4 select-text',
            payload.kind === 'text' ? 'flex overflow-hidden' : 'overflow-auto',
            'text-[var(--msg-tool-card-text)]',
          )}
        >
          {payload.kind === 'diff' && (
            <div className="flex flex-col gap-3">
              {payload.files.map((file) => (
                <div
                  key={file.key}
                  data-tool-payload-diff-file={file.filePath}
                  className="flex flex-col gap-2"
                >
                  {payload.files.length > 1 && (
                    <div
                      title={file.filePath}
                      className="truncate text-14 font-medium text-[var(--msg-tool-card-text)]"
                    >
                      {basename(file.filePath)}
                    </div>
                  )}
                  {file.diffs.length === 0 ? (
                    <span className="text-13 text-[var(--msg-tool-card-chevron)]">
                      {t('chat.agentActionRow.noContent')}
                    </span>
                  ) : (
                    file.diffs.map((diff, index) => (
                      <div key={diff.key} className="flex flex-col gap-1">
                        {file.diffs.length > 1 && (
                          <div className="text-12 text-[var(--msg-tool-card-chevron)]">
                            {diff.label ??
                              t('chat.lightbox.editIndex', {
                                index: index + 1,
                                total: file.diffs.length,
                              })}
                          </div>
                        )}
                        {'rawDiff' in diff ? (
                          <MarkdownDiffBlock raw={diff.rawDiff} />
                        ) : (
                          <DiffView
                            oldString={diff.oldString}
                            newString={diff.newString}
                            analysis={diff.analysis}
                          />
                        )}
                      </div>
                    ))
                  )}
                  {file.omittedDiffCount ? (
                    <span
                      data-diff-omitted-count={file.omittedDiffCount}
                      className="text-12 text-[var(--msg-tool-card-chevron)]"
                      aria-label={t('chat.lightbox.omittedDiffSegments', {
                        count: file.omittedDiffCount,
                      })}
                    >
                      {t('chat.lightbox.omittedDiffSegments', {
                        count: file.omittedDiffCount,
                      })}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          )}

          {payload.kind === 'text' && (
            <textarea
              ref={textareaRef}
              aria-label={payload.title}
              value={isEditingText ? draftText : payload.text}
              onChange={isEditingText ? (event) => setDraftText(event.target.value) : undefined}
              readOnly={!isEditingText}
              spellCheck={false}
              wrap="soft"
              className={cn(
                'h-full min-h-0 w-full resize-none rounded-lg border',
                'border-[var(--msg-code-block-border)] bg-[var(--msg-code-block-bg)]',
                'p-3',
                CHAT_COMPACT_CODE_CLASS,
                'text-[var(--msg-tool-card-text)] outline-none',
              )}
            />
          )}

          {payload.kind === 'json' && (
            <div className="flex flex-col gap-4">
              <div>
                <div className="mb-1 text-xs font-medium text-[var(--msg-tool-card-chevron)]">
                  Input
                </div>
                <pre
                  className={cn(
                    CHAT_CODE_SURFACE_CLASS,
                    CHAT_COMPACT_CODE_CLASS,
                    'overflow-x-auto p-3',
                    'text-[var(--msg-tool-card-text)] select-text whitespace-pre-wrap break-words',
                  )}
                >
                  {JSON.stringify(payload.toolInput, null, 2)}
                </pre>
              </div>
              {payload.toolResult && (
                <div>
                  <div className="mb-1 text-xs font-medium text-[var(--msg-tool-card-chevron)]">
                    Result
                  </div>
                  <pre
                    className={cn(
                      CHAT_CODE_SURFACE_CLASS,
                      CHAT_COMPACT_CODE_CLASS,
                      'overflow-x-auto p-3',
                      'text-[var(--msg-tool-card-text)] select-text whitespace-pre-wrap break-words',
                    )}
                  >
                    {payload.toolResult}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>

        {isEditingText && textEdit && (
          <div
            className={cn(
              'flex shrink-0 items-center justify-end gap-2 px-5 py-3',
              'border-t border-[var(--msg-tool-card-border)]',
            )}
          >
            <Button variant="secondary" size="md" compact type="button" onClick={handleClose}>
              {textEdit.cancelLabel}
            </Button>
            <Button variant="cta" size="md" compact type="button" onClick={handleSaveText}>
              {textEdit.saveLabel}
            </Button>
          </div>
        )}
      </div>
    </div>
  );

  return createPortal(overlay, document.body);
}
