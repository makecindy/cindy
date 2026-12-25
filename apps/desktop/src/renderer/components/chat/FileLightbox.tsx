import { usePreviewFocusReturn } from './PreviewChrome';
import { ActivePreviewCollection } from './AttachmentCollectionContext';
import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { useTranslation } from 'react-i18next';
import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { FileTypeTile } from '@/components/ui/file-type-tile';
import {
  canOpenSystemPreview,
  openSystemPreview,
  OpenInSystemActions,
  revealFileInFolder,
} from '@/features/cc-agent/workdir-browse/OpenInSystemActions';
import { formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { FileBodyView } from '@/features/cc-agent/workdir-browse/FileBodyView';
import { useFileContent, type FileContent } from '@/features/cc-agent/workdir-browse/hooks/useFileContent';
import { isImagePath } from '@/features/cc-agent/workdir-browse/lib/imageExt';
import { isPdfPath } from '@/features/cc-agent/workdir-browse/lib/pdfExt';
import { isXlsxPath } from '@/features/cc-agent/workdir-browse/lib/spreadsheetExt';
import { isLightboxCovered, useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { toLocalFileUrl } from '@/lib/localPathResolver';
import { createLogger } from '@/lib/logger';
import { fetchChatFileToCache } from '@/lib/remoteFileOpen';
import { isRemoteFileOrigin } from '@/lib/sessionFileOrigin';
import { openCindyPackageFile } from '@/cindy-brain/importCindyFile';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { isCindyPackageFilePath } from '../../../shared/cindyFile';
import {
  chatFileRevealCandidate,
  isSafetyDowngradedAttachment,
  saveChatAttachmentWithToasts,
} from '@/lib/chatAttachmentSave';
import { useChatSessionFile } from './ChatSessionFileContext';
import {
  PREVIEW_PANEL_CLASS,
  PREVIEW_PANEL_STYLE,
  PreviewHeader,
  PreviewFooter,
  PreviewScrim,
  previewCompactPanelStyle,
} from './PreviewChrome';
import { ImageLightbox } from './ImageLightbox';
import { VideoLightbox } from './VideoLightbox';
import { ModelLightbox } from './ModelLightbox';
import {
  FileSidebarAction,
  openResolvedFileInSidebar,
  resolveSidebarFileTarget,
} from './FileSidebarAction';
import {
  DisableAutoSidebarPreviewProvider,
  useAutoOpenInSidebar,
  useAutoSidebarPreviewDisabled,
} from './SidebarPreviewAction';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { getMediaPreviewOpenPreference } from '@/hooks/useMediaPreviewOpenPreference';

const log = createLogger('FileLightbox');

function useRevealablePath(candidate: string | null, refreshToken: number): string | null {
  const [approval, setApproval] = useState<{ path: string; refreshToken: number } | null>(null);
  useEffect(() => {
    setApproval(null);
    if (!candidate || !window.electronAPI.canRevealChatFile) return;
    let active = true;
    void window.electronAPI.canRevealChatFile(candidate).then(
      (allowed) => {
        if (active && allowed) setApproval({ path: candidate, refreshToken });
      },
      (error) => {
        if (active) log.warn('Reveal check failed', { code: extractIpcError(error)?.code ?? 'UNKNOWN' });
      },
    );
    return () => { active = false; };
  }, [candidate, refreshToken]);
  return approval?.path === candidate && approval.refreshToken === refreshToken ? candidate : null;
}

export function FileLightbox({
  filePath,
  fileName,
  triggerRef,
  onClose,
  changedBadge,
  refreshToken = 0,
  onRefreshed,
  trackPresence,
  forceModal,
}: {
  trackPresence?: boolean;
  filePath: string;
  fileName?: string;
  triggerRef?: React.RefObject<HTMLElement | null>;
  onClose(): void;
  changedBadge?: ReactNode;
  refreshToken?: number;
  onRefreshed?: (fresh: boolean) => void;
  forceModal?: boolean;
}) {
  const { t } = useTranslation();
  const restorePreviewFocus = usePreviewFocusReturn();
  const collection = useContext(ActivePreviewCollection);
  const ctx = useChatSessionFile();
  const remote = isRemoteFileOrigin(ctx.origin) ? ctx.origin : null;
  const [local, setLocal] = useState<string | null>(remote ? null : filePath);
  const [failed, setFailed] = useState(false);
  const [copyStale, setCopyStale] = useState(false);
  const [retry, setRetry] = useState(0);
  const overlay = useRef<HTMLDivElement>(null);
  useLightboxLayerPresence(trackPresence);
  const name = fileName ?? filePath.split(/[\\/]/).pop() ?? filePath;
  const kind = attachmentPreviewKind(filePath);
  const isCindyPackage = isCindyPackageFilePath(filePath);
  const downloadOnly = isSafetyDowngradedAttachment({ name, path: filePath });
  const rereadLocal = useRef<(() => void) | null>(null);
  const onRefreshedRef = useRef(onRefreshed);
  onRefreshedRef.current = onRefreshed;
  const pendingRefresh = useRef<FileContent | null>(null);
  const contentRef = useRef<FileContent | null>(null);
  const reportRefresh = useCallback((fresh: boolean) => {
    if (refreshToken > 0) onRefreshedRef.current?.(fresh);
  }, [refreshToken]);
  useEffect(() => {
    if (!remote) {
      setLocal(filePath);
      return;
    }
    let cancelled = false;
    setFailed(false);
    if (refreshToken === 0) setLocal(null);
    void fetchChatFileToCache(remote, ctx.workingDir, filePath)
      .then((result) => {
        if (cancelled) return;
        if (!result.ok) {
          setFailed(true);
          setCopyStale(true);
          reportRefresh(false);
          return;
        }
        setCopyStale(result.stale);
        setLocal(result.cachePath);
        if (refreshToken > 0) {
          pendingRefresh.current = contentRef.current;
          rereadLocal.current?.();
        }
      })
      .catch(() => {
        if (cancelled) return;
        setFailed(true);
        setCopyStale(true);
        reportRefresh(false);
      });
    return () => {
      cancelled = true;
    };
  }, [remote, ctx.workingDir, filePath, retry, refreshToken, reportRefresh]);
  const close = useCallback(() => {
    onClose();
    triggerRef?.current?.focus({ preventScroll: true });
  }, [onClose, triggerRef]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !event.repeat &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        !document.fullscreenElement &&
        !(overlay.current && isLightboxCovered(overlay.current)) &&
        !document.querySelector('[data-radix-popper-content-wrapper]')
      ) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    if (local && ['image', 'video', 'audio', 'model'].includes(kind)) return;
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [close, kind, local]);
  const fileLocation =
    local && !['image', 'video', 'audio', 'model'].includes(kind) ? splitLocalPath(local) : null;
  const revealPath = useRevealablePath(
    fileLocation && local === filePath ? chatFileRevealCandidate(ctx.origin, { name, path: filePath }) : null,
    refreshToken,
  );
  const { content, refresh } = useFileContent(fileLocation?.workdir ?? '', fileLocation?.relPath ?? '');
  contentRef.current = content;
  useEffect(() => {
    rereadLocal.current = refresh;
  }, [refresh]);
  useEffect(() => {
    if (refreshToken === 0 || remote) return;
    pendingRefresh.current = contentRef.current;
    refresh();
  }, [refreshToken, refresh, remote]);
  useEffect(() => {
    const before = pendingRefresh.current;
    if (!before || content === before) return;
    if (content.kind === 'loading') return;
    pendingRefresh.current = null;
    reportRefresh(content.kind !== 'error' && !copyStale);
  }, [content, copyStale, reportRefresh]);
  const unrenderable =
    content.kind === 'binary' &&
    !isImagePath(content.stat.relPath) &&
    !isPdfPath(content.stat.relPath) &&
    !isXlsxPath(content.stat.relPath);
  const disabled = useAutoSidebarPreviewDisabled();
  const sidebarTarget = useSidebarTargetSessionId(ctx.disableFileSidebar ? undefined : ctx.sessionId);
  const autoFileTarget =
    local &&
    !['image', 'video', 'audio', 'model'].includes(kind) &&
    !unrenderable &&
    (content.kind === 'text' || content.kind === 'binary')
      ? resolveSidebarFileTarget({ target: sidebarTarget, ctx, filePath, name, localPath: local })
      : null;
  const suppressAutoFile = useAutoOpenInSidebar({
    enabled:
      !forceModal &&
      !disabled &&
      !collection &&
      getMediaPreviewOpenPreference() === 'sidebar' &&
      autoFileTarget !== null,
    open: (isCurrent) => openResolvedFileInSidebar(autoFileTarget!, isCurrent),
    onOpened: close,
    errorKey: 'chat.markdownRenderer.openInSidebarFileBrowserFailed',
  });
  if (local && kind === 'image')
    return (
      <ImageLightbox
        src={toLocalFileUrl(local)}
        filename={name}
        onClose={close}
        sessionId={ctx.sessionId}
        trackPresence={false}
        forceModal={forceModal}
      />
    );
  if (local && (kind === 'video' || kind === 'audio'))
    return (
      <VideoLightbox
        src={
          kind === 'audio'
            ? toLocalFileUrl(local).replace('xdt-file:', 'xdt-audio:')
            : toLocalFileUrl(local)
        }
        filename={name}
        kind={kind}
        trackPresence={false}
        forceModal={forceModal}
        onClose={close}
      />
    );
  if (local && kind === 'model')
    return (
      <ModelLightbox
        filename={name}
        source={{ kind: 'local', absPath: local }}
        onClose={close}
        trackPresence={false}
        forceModal={forceModal}
      />
    );
  if (suppressAutoFile) return null;
  return createPortal(
    <>
    <PreviewScrim onClose={close} />
    <FocusScope
      onUnmountAutoFocus={restorePreviewFocus}
      trapped
      loop
      asChild
      onMountAutoFocus={(event) => {
        event.preventDefault();
        overlay.current?.focus();
      }}
    >
      <div
        ref={overlay}
        data-lightbox-layer
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={name}
        className={`z-fullscreen text-[var(--text-primary)] outline-none ${PREVIEW_PANEL_CLASS}`}
        style={unrenderable ? previewCompactPanelStyle(collection ? 64 : 0) : PREVIEW_PANEL_STYLE}
      >
        <div className={`absolute inset-0 pt-16 ${collection && kind !== 'pdf' ? 'pb-16' : ''}`}>
          {unrenderable ? (
            <div className="flex h-full flex-col items-center justify-center gap-5 overflow-y-auto px-6 py-4 text-center">
              <div className="flex flex-col items-center gap-3">
                <FileTypeTile name={name} />
                <div className="flex flex-col gap-1">
                  <p className="text-13 text-[var(--text-secondary)]">
                    {t(isCindyPackage ? 'cindyFiles.packageReadyHint' : 'ccAgent.workdirBrowse.unrenderable.notSupported')}
                  </p>
                  <p className="text-12 text-[var(--text-tertiary)]">{formatBytes(content.stat.size)}</p>
                </div>
              </div>
              {local && !downloadOnly && (
                <OpenInSystemActions key={filePath} absPath={local} fileName={filePath} primaryOnly onOpened={close} />
              )}
            </div>
          ) : fileLocation ? (
            <DisableAutoSidebarPreviewProvider>
              <FileBodyView
                workdir={fileLocation.workdir}
                relPath={fileLocation.relPath}
                content={content}
                sessionId={ctx.sessionId}
                allowEdit={false}
              />
            </DisableAutoSidebarPreviewProvider>
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-4">
              {failed ? (
                <>
                  <span>{t('logic.errors.openFileFailed')}</span>
                  <button type="button" onClick={() => setRetry((value) => value + 1)}>
                    {t('attachmentPreview.retry')}
                  </button>
                </>
              ) : (
                <Spinner />
              )}
            </div>
          )}
        </div>
        {kind !== 'pdf' ? <PreviewFooter collectionOnly /> : null}
        <PreviewHeader
          name={name}
          onClose={close}
          actions={
            <>
              {changedBadge}
              {local && !unrenderable && (content.kind === 'text' || content.kind === 'binary') && (
                <FileSidebarAction filePath={filePath} name={name} localPath={local} onOpened={close} />
              )}
            </>
          }
          detail={copyStale && local ? t('chat.remoteFile.staleBadge') : null}
          onSave={
            local
              ? () => {
                  if (downloadOnly) {
                    void saveChatAttachmentWithToasts(ctx, { name, path: filePath });
                    return;
                  }
                  void window.electronAPI
                    .saveMediaAs({ url: toLocalFileUrl(local) })
                    .catch(() => toast.error(t('chat.userMessage.attachmentSaveFailed')));
                }
              : undefined
          }
          menu={
            <>
              {!unrenderable && (
                <DropdownMenuItem
                  disabled={!local || downloadOnly}
                  onClick={() => {
                    if (!local) return;
                    if (isCindyPackage) {
                      close();
                      void openCindyPackageFile(local, undefined, { t });
                      return;
                    }
                    void window.electronAPI.openPath(local);
                  }}
                >
                  {t(isCindyPackage ? 'cindyFiles.installInCindy' : 'attachmentPreview.open')}
                </DropdownMenuItem>
              )}
              {unrenderable && local && !downloadOnly && !isCindyPackage && canOpenSystemPreview() && (
                <DropdownMenuItem onClick={() => void openSystemPreview(local, t('ccAgent.common.openFailed'))}>
                  {t('ccAgent.workdirBrowse.systemPreview')}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                disabled={!revealPath}
                onClick={() => {
                  if (revealPath) void revealFileInFolder(revealPath, t);
                }}
              >
                {t('chat.lightbox.openInExplorer')}
              </DropdownMenuItem>
            </>
          }
        />
      </div>
    </FocusScope>
    </>,
    document.body,
  );
}

function splitLocalPath(path: string) {
  const split = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return { workdir: split === 0 ? '/' : path.slice(0, split), relPath: path.slice(split + 1) };
}
