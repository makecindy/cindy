import { shouldShowOpenPathError, type PluginFileOpener } from '../../../shared/openPathResult';
import { isRemoteFileOpenBlocked } from '../../../shared/remoteFileOpenSafety';

import { lazy, Suspense, useEffect, useRef, useState, type ReactElement } from 'react';
import {
  AppWindow,
  ClipboardCopy,
  Copy,
  Download,
  FileCode,
  FolderOpen,
  FolderTree,
  Globe,
  Package,
  PanelRight,
  Puzzle,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { openCindyPackageFile } from '@/cindy-brain/importCindyFile';
import { isCindyPackageFilePath } from '../../../shared/cindyFile';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { formatFileLocation, type FileLocation } from '@/lib/fileLocation';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@/components/ui/dropdown-menu';
import {
  openDirInSidebarFileBrowser,
  openExternalFileInSidebarFileBrowser,
  openFileInSidebarFileBrowser,
} from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { sidebarTabLimitMessageKey } from '@/features/right-sidebar/lib/sidebarTabLimit';
import { isRemoteFileOrigin } from '@/lib/sessionFileOrigin';
import {
  copyRemoteChatFile,
  downloadRemoteChatEntry,
  openRemoteChatFile,
} from '@/lib/remoteFileOpen';
import { toWorkdirRel } from '../../../shared/workdirPath';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { openHtmlFileByPreference } from './messageLinkActions';
import { useChatSessionFile } from './ChatSessionFileContext';
import { isSeparateLinkActivation, linkMenuPosition } from './linkInteraction';

const SourcePreview = lazy(() =>
  import('./TextLightbox').then((module) => ({ default: module.TextLightbox })),
);

function PluginOpenItems({ path, close }: { path: string; close: () => void }) {
  const { t } = useTranslation();
  const [owner] = useState(getDataOwnerGeneration);
  const [plugins, setPlugins] = useState<PluginFileOpener[]>([]);

  useEffect(() => {
    let active = true;
    void window.electronAPI.listFileOpeners(path).then(
      (items) => {
        if (active && isDataOwnerGenerationCurrent(owner)) setPlugins(items);
      },
      () => {
        if (active && isDataOwnerGenerationCurrent(owner)) toast.error(t('chat.markdownRenderer.openLinkFailed'));
      },
    );
    return () => { active = false; };
  }, [path, owner, t]);

  async function open(instanceId: string) {
    close();
    if (!isDataOwnerGenerationCurrent(owner)) return;
    const opened = await window.electronAPI.openWithPlugin(path, instanceId).catch(() => false);
    if (!opened && isDataOwnerGenerationCurrent(owner)) {
      toast.error(t('chat.markdownRenderer.openWithAppFailed'));
    }
  }

  return plugins.map(({ instanceId, name }) => (
    <DropdownMenuItem key={instanceId} onClick={() => void open(instanceId)}>
      <Puzzle className="mr-2 h-4 w-4" />
      <span className="max-w-64 truncate">{t('chat.media.openWithPlugin', { name })}</span>
    </DropdownMenuItem>
  ));
}

export interface UseFileChipContextMenu {
  onContextMenu: (e: React.MouseEvent) => void;
  openAt: (x: number, y: number, trigger: HTMLElement) => void;
  onActivate: (
    event: React.MouseEvent<HTMLElement>,
    openDefault: () => void | Promise<void>,
  ) => void;
  menu: ReactElement;
}

export function useFileChipContextMenu({
  fileName,
  getAbsPath,
  canOpenInBrowser = false,
  sidebarFileBrowserKind = 'file',
  sidebarOpenSessionId,
  onViewSource,
  location,
}: {
  fileName: string;
  getAbsPath: () => Promise<string> | string;
  canOpenInBrowser?: boolean;
  sidebarFileBrowserKind?: 'file' | 'directory';
  sidebarOpenSessionId?: string;
  onViewSource?: () => void | Promise<void>;
  location?: FileLocation;
}): UseFileChipContextMenu {
  const { t } = useTranslation();
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const [sourcePath, setSourcePath] = useState<string | null>(null);
  const sessionFileCtx = useChatSessionFile();
  const remoteOrigin = isRemoteFileOrigin(sessionFileCtx.origin) ? sessionFileCtx.origin : null;
  const sidebarFileTargetSessionId = useSidebarTargetSessionId(
    sessionFileCtx.disableFileSidebar ? undefined : sessionFileCtx.sessionId,
  );
  const sidebarBrowserTargetSessionId = useSidebarTargetSessionId(
    sessionFileCtx.disableFileSidebar ? undefined : sidebarOpenSessionId ?? sessionFileCtx.sessionId,
  );
  const copyLocation =
    location && sidebarFileBrowserKind === 'file'
      ? formatFileLocation(sessionFileCtx.workingDir, location)
      : null;

  async function handleCopyLocation(): Promise<void> {
    setMenuPos(null);
    if (!copyLocation) return;
    try {
      await navigator.clipboard.writeText(copyLocation);
      toast.success(t('chat.markdownRenderer.locationCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  async function handleCopyFile(): Promise<void> {
    setMenuPos(null);
    const abs = await getAbsPath();
    if (remoteOrigin) {
      await copyRemoteChatFile(remoteOrigin, sessionFileCtx.workingDir, abs);
      return;
    }
    const res = await window.electronAPI.copyMediaToClipboard({ filePath: abs });
    if (res.success) toast.success(t('chat.markdownRenderer.fileCopied'));
    else toast.error(res.error ?? t('chat.media.copyFailed'));
  }

  async function handleCopyPath(): Promise<void> {
    setMenuPos(null);
    const abs = await getAbsPath();
    try {
      await navigator.clipboard.writeText(abs);
      toast.success(t('chat.markdownRenderer.pathCopied'));
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  async function handleReveal(): Promise<void> {
    setMenuPos(null);
    const abs = await getAbsPath();
    if (remoteOrigin) {
      await downloadRemoteChatEntry(remoteOrigin, sessionFileCtx.workingDir, abs);
      return;
    }
    const res = await window.electronAPI.showItemInFolder({ filePath: abs });
    if (!res.success) toast.error(res.error ?? t('chat.media.openFolderFailed'));
  }

  async function handleOpenInBrowser(): Promise<void> {
    setMenuPos(null);
    const abs = await getAbsPath();
    await openHtmlFileByPreference(
      sidebarBrowserTargetSessionId ?? sidebarFileTargetSessionId ?? '',
      abs,
      t,
      sessionFileCtx,
      'external',
    );
  }

  async function handleOpenInSidebar(): Promise<void> {
    setMenuPos(null);
    if (!sidebarBrowserTargetSessionId) return;
    const abs = await getAbsPath();
    await openHtmlFileByPreference(
      sidebarBrowserTargetSessionId,
      abs,
      t,
      sessionFileCtx,
      'sidebar',
    );
  }

  async function handleOpenInSidebarFileBrowser(): Promise<void> {
    setMenuPos(null);
    const sessionId = sidebarFileTargetSessionId;
    if (!sessionId) return;
    const abs = await getAbsPath();
    const rel = toWorkdirRel(sessionFileCtx.workingDir, abs);
    try {
      if (sidebarFileBrowserKind === 'directory') {
        if (!rel) {
          toast.error(t('chat.markdownRenderer.openInSidebarFileBrowserOutsideWorkdir'));
          return;
        }
        await openDirInSidebarFileBrowser(sessionId, rel);
        return;
      }
      if (rel) {
        await openFileInSidebarFileBrowser(sessionId, rel);
        return;
      }
      if (remoteOrigin) {
        toast.error(t('chat.markdownRenderer.openInSidebarFileBrowserOutsideWorkdir'));
        return;
      }
      await openExternalFileInSidebarFileBrowser(sessionId, abs);
    } catch (error) {
      toast.error(t(sidebarTabLimitMessageKey(error) ?? 'chat.markdownRenderer.openInSidebarFileBrowserFailed'));
    }
  }

  async function handleViewSource(): Promise<void> {
    setMenuPos(null);
    if (onViewSource) await onViewSource();
    else setSourcePath(await getAbsPath());
  }

  async function handleOpenWithDefault(): Promise<void> {
    setMenuPos(null);
    const abs = await getAbsPath();
    if (sidebarFileBrowserKind === 'file' && isCindyPackageFilePath(abs)) {
      await openCindyPackageFile(abs, sessionFileCtx, { t });
      return;
    }
    if (remoteOrigin) {
      if (sidebarFileBrowserKind === 'directory') {
        await downloadRemoteChatEntry(remoteOrigin, sessionFileCtx.workingDir, abs);
      } else {
        await openRemoteChatFile(remoteOrigin, sessionFileCtx.workingDir, abs);
      }
      return;
    }
    const res = await window.electronAPI.openPath(abs, undefined, 'system');
    if (shouldShowOpenPathError(res))
      toast.error(res.error ?? t('chat.markdownRenderer.openWithAppFailed'));
  }

  const openAt: UseFileChipContextMenu['openAt'] = (x, y, trigger) => {
    triggerRef.current = trigger;
    setMenuPos({ x, y });
  };

  const onContextMenu = (e: React.MouseEvent): void => {
    e.preventDefault();
    e.stopPropagation();
    if (e.ctrlKey && e.button === 0 && e.buttons === 1 && !remoteOrigin &&
        sidebarFileBrowserKind === 'file' && !canOpenInBrowser) {
      void handleOpenWithDefault().catch(() => toast.error(t('chat.markdownRenderer.openWithAppFailed')));
      return;
    }
    const { x, y } = linkMenuPosition(e as React.MouseEvent<HTMLElement>);
    openAt(x, y, e.currentTarget as HTMLElement);
  };
  const onActivate: UseFileChipContextMenu['onActivate'] = (event, openDefault) => {
    event.preventDefault();
    event.stopPropagation();
    void (async () => {
      if (!isSeparateLinkActivation(event)) await openDefault();
      else if (canOpenInBrowser) await handleOpenInBrowser();
      else await handleOpenWithDefault();
    })().catch(() => toast.error(t('chat.markdownRenderer.openWithAppFailed')));
  };

  const run = (action: () => Promise<void>) => () => {
    void action().catch(() => toast.error(t('chat.markdownRenderer.openLinkFailed')));
  };
  const canLocateInSidebar = Boolean(sidebarFileTargetSessionId && sessionFileCtx.workingDir);
  const isCindyPackage =
    sidebarFileBrowserKind === 'file' && isCindyPackageFilePath(fileName);
  const canOpenWithDefault =
    sidebarFileBrowserKind === 'file' &&
    !isCindyPackage &&
    !(remoteOrigin && isRemoteFileOpenBlocked(fileName));
  const hasOpenActions =
    canOpenInBrowser || isCindyPackage || canLocateInSidebar || canOpenWithDefault;
  const menu = (
    <>
      <DropdownMenu
        open={menuPos !== null}
        onOpenChange={(open) => {
          if (!open) setMenuPos(null);
        }}
      >
        <DropdownMenuFixedAnchor x={menuPos?.x ?? 0} y={menuPos?.y ?? 0} />
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          onClick={(event) => event.stopPropagation()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (triggerRef.current?.isConnected) triggerRef.current.focus({ preventScroll: true });
          }}
        >
          {canOpenInBrowser ? (
            <>
              {sidebarBrowserTargetSessionId ? (
                <DropdownMenuItem onClick={run(handleOpenInSidebar)}>
                  <PanelRight className="mr-2 h-4 w-4" />
                  {t('chat.markdownRenderer.openInSidebarBrowser')}
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem onClick={run(handleOpenInBrowser)}>
                <Globe className="mr-2 h-4 w-4" />
                {t('chat.markdownRenderer.openInDefaultBrowser')}
                <DropdownMenuShortcut aria-hidden>
                  {t('chat.markdownRenderer.shiftClick')}
                </DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={run(handleViewSource)}>
                <FileCode className="mr-2 h-4 w-4" />
                {t('chat.markdownRenderer.viewSourceFile')}
              </DropdownMenuItem>
            </>
          ) : (
            <>
              {isCindyPackage ? (
                <DropdownMenuItem onClick={run(handleOpenWithDefault)}>
                  <Package className="mr-2 h-4 w-4" />
                  {t('cindyFiles.installInCindy')}
                </DropdownMenuItem>
              ) : null}
              {canLocateInSidebar ? (
                <DropdownMenuItem onClick={run(handleOpenInSidebarFileBrowser)}>
                  <FolderTree className="mr-2 h-4 w-4" />
                  {t('chat.markdownRenderer.openInSidebarFileBrowser')}
                </DropdownMenuItem>
              ) : null}
              {canOpenWithDefault ? (
                <DropdownMenuItem onClick={run(handleOpenWithDefault)}>
                  <AppWindow className="mr-2 h-4 w-4" />
                  {t('chat.media.openWithApp')}
                  <DropdownMenuShortcut aria-hidden>
                    {t('chat.markdownRenderer.shiftClick')}
                  </DropdownMenuShortcut>
                </DropdownMenuItem>
              ) : null}
            </>
          )}
          {menuPos && location && canOpenWithDefault && !remoteOrigin &&
          (!sessionFileCtx.sessionId || sessionFileCtx.localConfirmed === true) ? (
            <PluginOpenItems
              key={location.absPath}
              path={location.absPath}
              close={() => setMenuPos(null)}
            />
          ) : null}
          {hasOpenActions ? <DropdownMenuSeparator /> : null}
          <DropdownMenuItem onClick={run(handleReveal)}>
            {remoteOrigin ? (
              <Download className="mr-2 h-4 w-4" />
            ) : (
              <FolderOpen className="mr-2 h-4 w-4" />
            )}
            {remoteOrigin
              ? t('chat.remoteFile.downloadToLocal')
              : t('chat.markdownRenderer.revealFile')}
          </DropdownMenuItem>
          {!canOpenInBrowser && !(remoteOrigin && sidebarFileBrowserKind === 'directory') ? (
            <DropdownMenuItem onClick={run(handleCopyFile)}>
              <Copy className="mr-2 h-4 w-4" />
              {t('chat.markdownRenderer.copyFile')}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onClick={run(handleCopyPath)}>
            <ClipboardCopy className="mr-2 h-4 w-4" />
            {t('chat.markdownRenderer.copyFilePath')}
          </DropdownMenuItem>
          {copyLocation ? (
            <DropdownMenuItem onClick={run(handleCopyLocation)}>
              <ClipboardCopy className="mr-2 h-4 w-4" />
              {t('chat.markdownRenderer.copyLocation')}
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {sourcePath ? (
        <Suspense fallback={null}>
          <SourcePreview
            filePath={sourcePath}
            initialLine={location?.line}
            triggerRef={triggerRef}
            onClose={() => setSourcePath(null)}
          />
        </Suspense>
      ) : null}
    </>
  );

  return { onContextMenu, onActivate, openAt, menu };
}
