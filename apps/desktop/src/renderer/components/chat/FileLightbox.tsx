import { usePreviewFocusReturn } from './PreviewChrome';
import { ActivePreviewCollection } from './AttachmentCollectionContext';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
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
import { isDocxPath } from '@/features/cc-agent/workdir-browse/lib/docxExt';
import { isXlsxPath } from '@/features/cc-agent/workdir-browse/lib/spreadsheetExt';
import { isLightboxCovered, useLightboxLayerPresence } from '@/lib/lightboxLayer';
import { toLocalFileUrl } from '@/lib/localPathResolver';
import { fetchChatFileToCache } from '@/lib/remoteFileOpen';
import { createDownloadProgressTracker, observeFileTransferProgress } from '@/lib/fileTransferProgress';
import { isRemoteFileOrigin, toRemoteMediaOrigin } from '@/lib/sessionFileOrigin';
import { openCindyPackageFile } from '@/cindy-brain/importCindyFile';
import { toast } from '@/lib/toast';
import { isCindyPackageFilePath } from '../../../shared/cindyFile';
import { initialDownloadProgress } from '../../../shared/downloadProgress';
import { rewriteToRemoteMediaOrigin } from '../../../shared/remoteMediaUrl';
import { imageThumbnailUrl, remoteVideoCoverUrl } from '@/lib/mediaThumbnail';
import { isRemoteFileOpenBlocked } from '../../../shared/remoteFileOpenSafety';
import {
  isChatFileRevealCandidate,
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
import { RemoteFileWaiting } from './RemoteFileWaiting';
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

type PendingDocxRetry = {
  workdir: string;
  relPath: string;
  size: number;
  mtimeMs: number;
};

type PendingRefresh = {
  content: FileContent;
  requestId: number;
  report: (fresh: boolean) => void;
  retainDocx?: boolean;
  docxRetry?: PendingDocxRetry;
  docx?: { readSettled: boolean; key?: string };
};

type DocxRenderState = {
  key: string;
  relPath: string;
  attempt: number;
  status: 'pending' | 'rendered' | 'error';
};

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
  const dataOwner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const remote = isRemoteFileOrigin(ctx.origin) ? ctx.origin : null;
  const remoteKey = remote
    ? JSON.stringify([
        remote.kind === 'device'
          ? ['device', remote.deviceId, remote.ssh?.sessionId ?? null, remote.ssh?.remoteHostId ?? null]
          : ['ssh', remote.remoteHostId],
        ctx.workingDir,
        filePath,
        ctx.sessionId ?? null,
        dataOwner.dataOwnerId,
        dataOwner.generation,
      ])
    : null;
  const remoteOriginRef = useRef(remote);
  remoteOriginRef.current = remote;
  const remoteKeyRef = useRef<string | null>(null);
  const requestGeneration = useRef(0);
  const [localCopy, setLocal] = useState<string | null>(remote ? null : filePath);
  const local = remote && remoteKeyRef.current !== remoteKey ? null : localCopy;
  const remoteCopyIdentity = remote
    ? {
        sourceId: JSON.stringify([
          remote.kind === 'device'
            ? ['device', remote.deviceId, remote.ssh?.sessionId ?? null, remote.ssh?.remoteHostId ?? null]
            : ['ssh', remote.remoteHostId],
          ctx.sessionId ?? null,
          dataOwner.dataOwnerId,
          dataOwner.generation,
        ]),
        documentId: JSON.stringify([ctx.workingDir, filePath]),
      }
    : null;
  const [failed, setFailed] = useState(false);
  const [copyStale, setCopyStale] = useState(false);
  const copyStaleRef = useRef(copyStale);
  copyStaleRef.current = copyStale;
  const [retry, setRetry] = useState(0);
  const [docxRetryKey, setDocxRetryKey] = useState(0);
  const [progress, setProgress] = useState(initialDownloadProgress);
  const [unplayable, setUnplayable] = useState<string | null>(null);
  const overlay = useRef<HTMLDivElement>(null);
  useLightboxLayerPresence(trackPresence);
  const name = fileName ?? filePath.split(/[\\/]/).pop() ?? filePath;
  const kind = attachmentPreviewKind(filePath);
  const disabled = useAutoSidebarPreviewDisabled();
  const sidebarTarget = useSidebarTargetSessionId(ctx.disableFileSidebar ? undefined : ctx.sessionId);
  const opensInSidebar =
    !forceModal && !disabled && !collection && getMediaPreviewOpenPreference() === 'sidebar';
  const device = remote?.kind === 'device' && !remote.ssh && !isSharedTaskPeer(remote.deviceId) ? remote : null;
  const deviceUrl = device
    ? rewriteToRemoteMediaOrigin(
        kind === 'audio' ? toLocalFileUrl(filePath).replace('xdt-file:', 'xdt-audio:') : toLocalFileUrl(filePath),
        toRemoteMediaOrigin(device, ctx.workingDir),
      )
    : null;
  const playUrl =
    deviceUrl &&
    (kind === 'video' || kind === 'audio') &&
    refreshToken === 0 &&
    unplayable !== deviceUrl &&
    !(opensInSidebar && sidebarTarget)
      ? deviceUrl
      : null;
  const coverUrl = deviceUrl
    ? kind === 'image' ? imageThumbnailUrl(deviceUrl) : remoteVideoCoverUrl(deviceUrl)
    : undefined;
  const isCindyPackage = isCindyPackageFilePath(filePath);
  const downloadOnly = isSafetyDowngradedAttachment({ name, path: filePath });
  const canOpen = !downloadOnly && !(remote && [filePath, local ?? ''].some(isRemoteFileOpenBlocked));
  const revealPath = local === filePath && isChatFileRevealCandidate(ctx.origin, { name, path: filePath })
    ? filePath : null;
  const rereadLocal = useRef<((options?: { preserveEditor?: boolean }) => void) | null>(null);
  const onRefreshedRef = useRef(onRefreshed);
  onRefreshedRef.current = onRefreshed;
  const pendingRefresh = useRef<PendingRefresh | null>(null);
  const contentRef = useRef<FileContent | null>(null);
  const displayedDocxRef = useRef<{
    content: FileContent;
    workdir: string;
    relPath: string;
  } | null>(null);
  const isPreviewFailedRef = useRef<
    ((content: FileContent, targetRelPath: string) => boolean) | null
  >(null);
  const docxRenderRef = useRef<DocxRenderState | null>(null);
  const settlePendingDocxRefresh = useCallback(() => {
    const pending = pendingRefresh.current;
    if (!pending?.docx || !pending.docx.readSettled || !pending.docx.key) return;
    if (pending.requestId !== requestGeneration.current) {
      pendingRefresh.current = null;
      return;
    }
    const renderState = docxRenderRef.current;
    if (!renderState || renderState.key !== pending.docx.key) return;
    if (renderState.status === 'pending') return;
    pendingRefresh.current = null;
    pending.report(renderState.status === 'rendered' && !copyStaleRef.current);
  }, []);
  useLayoutEffect(
    () => () => {
      requestGeneration.current += 1;
    },
    [
      remoteKey,
      ctx.workingDir,
      ctx.sessionId,
      filePath,
      playUrl,
      retry,
      refreshToken,
      dataOwner.dataOwnerId,
      dataOwner.generation,
    ],
  );
  useEffect(() => {
    const requestRemote = remoteOriginRef.current;
    if (!requestRemote) {
      remoteKeyRef.current = null;
      setLocal(filePath);
      return;
    }
    if (playUrl) return;
    const requestId = ++requestGeneration.current;
    const requestRefreshToken = refreshToken;
    const notifyRefresh = onRefreshedRef.current;
    const targetChanged = remoteKeyRef.current !== remoteKey;
    remoteKeyRef.current = remoteKey;
    let cancelled = false;
    let settled = false;
    const isCurrentRequest = () =>
      !cancelled && requestGeneration.current === requestId;
    const reportRequestRefresh = (fresh: boolean) => {
      if (requestRefreshToken > 0) notifyRefresh?.(fresh);
    };
    setFailed(false);
    setProgress(initialDownloadProgress());
    if (requestRefreshToken === 0 || targetChanged) {
      setLocal(null);
      pendingRefresh.current = null;
      displayedDocxRef.current = null;
    }
    const track = createDownloadProgressTracker();
    const transfer = observeFileTransferProgress((event) => {
      if (!isCurrentRequest()) return;
      setProgress(track(event));
    });
    void fetchChatFileToCache(requestRemote, ctx.workingDir, filePath, transfer.requestId)
      .finally(() => {
        settled = true;
        transfer.dispose();
      })
      .then((result) => {
        if (!isCurrentRequest()) return;
        if (!result.ok) {
          if (result.code === 'FORBIDDEN' && isDocxPath(filePath)) {
            pendingRefresh.current = null;
            displayedDocxRef.current = null;
            setLocal(null);
          } else if (isDocxPath(filePath)) {
            pendingRefresh.current = null;
          }
          setFailed(true);
          setCopyStale(true);
          reportRequestRefresh(false);
          return;
        }
        setCopyStale(result.stale);
        setLocal(result.cachePath);
        if (requestRefreshToken > 0) {
          const previous = contentRef.current;
          const previousDocx = previous?.kind === 'loading'
            ? displayedDocxRef.current?.content
            : previous;
          const previousDocxTarget = previousDocx?.kind === 'binary'
            && isDocxPath(previousDocx.stat.relPath)
            ? previousDocx
            : null;
          const pendingContent = previousDocxTarget ?? previous;
          const failedDocx = previousDocxTarget
            ? Boolean(
                isPreviewFailedRef.current?.(
                  previousDocxTarget,
                  previousDocxTarget.stat.relPath,
                ),
              )
            : false;
          const previousDocxLocation = previousDocxTarget
            && displayedDocxRef.current?.content === previousDocxTarget
            ? displayedDocxRef.current
            : null;
          const docxRetry = failedDocx && previousDocxLocation && previousDocxTarget
            ? {
                workdir: previousDocxLocation.workdir,
                relPath: previousDocxLocation.relPath,
                size: previousDocxTarget.stat.size,
                mtimeMs: previousDocxTarget.stat.mtimeMs,
              }
            : undefined;
          pendingRefresh.current = pendingContent ? {
            content: pendingContent,
            requestId,
            report: reportRequestRefresh,
            ...(previousDocxTarget ? { retainDocx: !failedDocx } : {}),
            ...(docxRetry ? { docxRetry } : {}),
            ...(isDocxPath(filePath) ? { docx: { readSettled: false } } : {}),
          } : null;
          if (previousDocxTarget) {
            rereadLocal.current?.({ preserveEditor: true });
          } else {
            rereadLocal.current?.();
          }
        }
      })
      .catch(() => {
        if (!isCurrentRequest()) return;
        if (isDocxPath(filePath)) pendingRefresh.current = null;
        setFailed(true);
        setCopyStale(true);
        reportRequestRefresh(false);
      });
    return () => {
      cancelled = true;
      requestGeneration.current += 1;
      transfer.dispose();
      if (!settled) void window.electronAPI.fileBrowser.chatCancel(transfer.requestId).catch(() => {});
    };
  }, [remoteKey, ctx.workingDir, filePath, playUrl, retry, refreshToken]);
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
    if (playUrl || (local && ['image', 'video', 'audio', 'model'].includes(kind))) return;
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [close, kind, local, playUrl]);
  const fileLocation =
    local && !['image', 'video', 'audio', 'model'].includes(kind) ? splitLocalPath(local) : null;
  const { content, refresh, setPreviewFailed, isPreviewFailed } = useFileContent(
    fileLocation?.workdir ?? '',
    fileLocation?.relPath ?? '',
  );
  isPreviewFailedRef.current = isPreviewFailed;
  contentRef.current = content;
  const displayedDocxLocation =
    remote && content.kind === 'binary' && isDocxPath(content.stat.relPath) ? fileLocation : null;
  if (displayedDocxLocation) {
    displayedDocxRef.current = {
      content,
      workdir: displayedDocxLocation.workdir,
      relPath: displayedDocxLocation.relPath,
    };
  }
  const pendingRefreshContent = pendingRefresh.current?.content ?? null;
  const retainedRemoteDocx =
    remote &&
    content.kind === 'loading' &&
    pendingRefresh.current?.retainDocx !== false &&
    pendingRefreshContent?.kind === 'binary' &&
    isDocxPath(pendingRefreshContent.stat.relPath) &&
    displayedDocxRef.current?.content === pendingRefreshContent
      ? displayedDocxRef.current
      : null;
  const bodyContent = retainedRemoteDocx?.content ?? content;
  const bodyLocation = retainedRemoteDocx
    ? { workdir: retainedRemoteDocx.workdir, relPath: retainedRemoteDocx.relPath }
    : fileLocation;
  const displayedDocx =
    bodyLocation !== null &&
    bodyContent.kind === 'binary' &&
    bodyContent.stat.relPath === bodyLocation.relPath &&
    isDocxPath(bodyContent.stat.relPath);
  const docxRenderKey =
    displayedDocx && bodyLocation && bodyContent.kind === 'binary'
      ? JSON.stringify([
          remoteCopyIdentity?.sourceId ?? null,
          remoteCopyIdentity?.documentId ?? null,
          bodyLocation.workdir,
          bodyLocation.relPath,
          bodyContent.stat.size,
          bodyContent.stat.mtimeMs,
        ])
      : null;
  useLayoutEffect(() => {
    if (docxRenderKey && bodyLocation) {
      const current = docxRenderRef.current;
      if (
        !current ||
        current.key !== docxRenderKey ||
        current.relPath !== bodyLocation.relPath ||
        current.attempt !== docxRetryKey
      ) {
        docxRenderRef.current = {
          key: docxRenderKey,
          relPath: bodyLocation.relPath,
          attempt: docxRetryKey,
          status: 'pending',
        };
      }
    } else {
      docxRenderRef.current = null;
    }
  }, [docxRenderKey, bodyLocation?.relPath, docxRetryKey]);
  const handlePreviewRenderStateChange = useCallback(
    (failed: boolean, target: { relPath: string; cachePath?: string }) => {
      const renderState = docxRenderRef.current;
      if (
        !docxRenderKey ||
        !renderState ||
        renderState.key !== docxRenderKey ||
        renderState.relPath !== target.relPath ||
        renderState.attempt !== docxRetryKey
      ) {
        return;
      }
      setPreviewFailed(failed, target);
      renderState.status = failed ? 'error' : 'rendered';
      settlePendingDocxRefresh();
    },
    [docxRenderKey, docxRetryKey, setPreviewFailed, settlePendingDocxRefresh],
  );
  if (pendingRefresh.current?.docxRetry && bodyContent.kind === 'loading') {
    pendingRefresh.current.docxRetry = undefined;
  }
  useEffect(() => {
    rereadLocal.current = refresh;
  }, [refresh]);
  useEffect(() => {
    if (refreshToken === 0 || remote) return;
    const requestId = ++requestGeneration.current;
    const notifyRefresh = onRefreshedRef.current;
    const pendingContent = contentRef.current ?? { kind: 'empty' as const };
    const location = local ? splitLocalPath(local) : null;
    const failedDocx = pendingContent.kind === 'binary'
      && isDocxPath(pendingContent.stat.relPath)
      && Boolean(isPreviewFailedRef.current?.(pendingContent, pendingContent.stat.relPath));
    const docxRetry = failedDocx && location && pendingContent.kind === 'binary'
      ? {
          workdir: location.workdir,
          relPath: location.relPath,
          size: pendingContent.stat.size,
          mtimeMs: pendingContent.stat.mtimeMs,
        }
      : undefined;
    pendingRefresh.current = {
      content: pendingContent,
      requestId,
      report: (fresh: boolean) => {
        if (refreshToken > 0) notifyRefresh?.(fresh);
      },
      ...(docxRetry ? { docxRetry } : {}),
      ...(local && isDocxPath(local) ? { docx: { readSettled: false } } : {}),
    };
    if (pendingContent.kind === 'binary' && isDocxPath(pendingContent.stat.relPath)) {
      refresh({ preserveEditor: true });
    } else {
      refresh();
    }
  }, [refreshToken, refresh, remote, local]);
  useEffect(() => {
    const before = pendingRefresh.current;
    if (!before || content === before.content) return;
    if (content.kind === 'loading') {
      if (before.docx) before.docx.readSettled = false;
      return;
    }
    const retry = before.docxRetry;
    if (
      retry &&
      content.kind === 'binary' &&
      isDocxPath(content.stat.relPath) &&
      content.stat.relPath === retry.relPath &&
      content.stat.size === retry.size &&
      content.stat.mtimeMs === retry.mtimeMs &&
      bodyLocation?.workdir === retry.workdir &&
      bodyLocation.relPath === retry.relPath
    ) {
      before.docxRetry = undefined;
      if (before.docx && docxRenderRef.current) {
        docxRenderRef.current.status = 'pending';
      }
      setDocxRetryKey((value) => value + 1);
    }
    if (before.docx && content.kind === 'binary' && isDocxPath(content.stat.relPath)) {
      before.content = content;
      before.docx.readSettled = true;
      before.docx.key = docxRenderKey ?? undefined;
      settlePendingDocxRefresh();
      return;
    }
    pendingRefresh.current = null;
    if (before.requestId === requestGeneration.current) {
      before.report(content.kind !== 'error' && !copyStale);
    }
  }, [
    content,
    copyStale,
    bodyLocation?.workdir,
    bodyLocation?.relPath,
    docxRenderKey,
    settlePendingDocxRefresh,
  ]);
  const unrenderable =
    content.kind === 'binary' &&
    !isImagePath(content.stat.relPath) &&
    !isPdfPath(content.stat.relPath) &&
    !isXlsxPath(content.stat.relPath) &&
    !isDocxPath(content.stat.relPath);
  const autoFileTarget =
    local &&
    !['image', 'video', 'audio', 'model'].includes(kind) &&
    !unrenderable &&
    (content.kind === 'text' || content.kind === 'binary')
      ? resolveSidebarFileTarget({ target: sidebarTarget, ctx, filePath, name, localPath: local })
      : null;
  const suppressAutoFile = useAutoOpenInSidebar({
    enabled: opensInSidebar && autoFileTarget !== null,
    open: (isCurrent) => openResolvedFileInSidebar(autoFileTarget!, isCurrent),
    onOpened: close,
    errorKey: 'chat.markdownRenderer.openInSidebarFileBrowserFailed',
  });
  if (playUrl)
    return (
      <VideoLightbox
        src={playUrl}
        filename={name}
        kind={kind === 'audio' ? 'audio' : 'video'}
        trackPresence={false}
        forceModal={forceModal}
        onClose={close}
        onUnplayable={() => setUnplayable(playUrl)}
      />
    );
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
              {local && canOpen && (
                <OpenInSystemActions key={filePath} absPath={local} fileName={filePath} primaryOnly onOpened={close} />
              )}
            </div>
          ) : bodyLocation ? (
            <DisableAutoSidebarPreviewProvider>
              <FileBodyView
                key={docxRetryKey}
                workdir={bodyLocation.workdir}
                relPath={bodyLocation.relPath}
                content={bodyContent}
                sessionId={ctx.sessionId}
                allowEdit={false}
                remoteCopyIdentity={remoteCopyIdentity}
                onPdfRenderStateChange={displayedDocx ? handlePreviewRenderStateChange : undefined}
              />
            </DisableAutoSidebarPreviewProvider>
          ) : failed ? (
            <div className="flex h-full flex-col items-center justify-center gap-4">
              <span>{t('logic.errors.openFileFailed')}</span>
              <button type="button" onClick={() => setRetry((value) => value + 1)}>
                {t('attachmentPreview.retry')}
              </button>
            </div>
          ) : (
            <RemoteFileWaiting name={name} coverUrl={coverUrl} progress={progress} />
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
                  disabled={!local || !canOpen}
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
              {unrenderable && local && canOpen && !isCindyPackage && canOpenSystemPreview() && (
                <DropdownMenuItem onClick={() => void openSystemPreview(local, t('ccAgent.common.openFailed'))}>
                  {t('ccAgent.workdirBrowse.systemPreview')}
                </DropdownMenuItem>
              )}
              <ChatFileRevealItem key={revealPath} filePath={revealPath} />
            </>
          }
        />
      </div>
    </FocusScope>
    </>,
    document.body,
  );
}

function ChatFileRevealItem({ filePath }: { filePath: string | null }) {
  const { t } = useTranslation();
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    if (!filePath || !window.electronAPI.canRevealChatFile) return;
    let cancelled = false;
    void window.electronAPI.canRevealChatFile(filePath).catch(() => false).then((result) => {
      if (!cancelled) setAllowed(result === true);
    });
    return () => { cancelled = true; };
  }, [filePath]);
  return (
    <DropdownMenuItem
      disabled={!allowed}
      onClick={() => {
        if (allowed && filePath) void revealFileInFolder({ filePath, chatFile: true }, t);
      }}
    >
      {t('chat.lightbox.openInExplorer')}
    </DropdownMenuItem>
  );
}

function splitLocalPath(path: string) {
  const split = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return { workdir: split === 0 ? '/' : path.slice(0, split), relPath: path.slice(split + 1) };
}
