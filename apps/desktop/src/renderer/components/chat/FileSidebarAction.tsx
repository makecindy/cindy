import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { isXlsxPath } from '@/features/cc-agent/workdir-browse/lib/spreadsheetExt';
import { isDroppedFilePreviewSupported } from '@/features/right-sidebar/plugins/file-browser/dropExternalFile';
import { isSafetyDowngradedAttachment } from '@/lib/chatAttachmentSave';
import { fileBrowserApiFor } from '@/lib/fileBrowserTransport';
import { originDeviceId } from '@/lib/sessionFileOrigin';
import { basename } from '@/lib/utils';
import { isCindyPackageFilePath } from '../../../shared/cindyFile';
import { toWorkdirRel } from '../../../shared/workdirPath';
import { useChatSessionFile, type ChatSessionFileContextValue } from './ChatSessionFileContext';
import { SidebarPreviewAction } from './SidebarPreviewAction';

interface SidebarFileTarget {
  target: string;
  rel: string | null;
  localPath: string | null;
  projectToCheck?: Pick<ChatSessionFileContextValue, 'workingDir' | 'origin'>;
}

export function resolveSidebarFileTarget({
  target,
  ctx,
  filePath,
  name,
  localPath,
}: {
  target: string | undefined;
  ctx: Pick<ChatSessionFileContextValue, 'sessionId' | 'workingDir' | 'origin'>;
  filePath: string;
  name: string;
  localPath: string | null;
}): SidebarFileTarget | null {
  if (!target || !ctx.workingDir || isCindyPackageFilePath(filePath)) return null;
  const rel = target === ctx.sessionId ? toWorkdirRel(ctx.workingDir, filePath) : null;
  const restricted = isSafetyDowngradedAttachment({ name, path: filePath });
  if (restricted) {
    if (!rel || name !== basename(rel) || attachmentPreviewKind(rel) !== 'text') return null;
  }
  if (!rel && (!localPath || !isDroppedFilePreviewSupported(localPath))) return null;
  const projectOnly = restricted || (attachmentPreviewKind(filePath) === 'file' && !isXlsxPath(filePath));
  return { target, rel, localPath, projectToCheck: rel && projectOnly ? ctx : undefined };
}

export async function openResolvedFileInSidebar(
  resolved: SidebarFileTarget,
  isCurrent: () => boolean,
): Promise<boolean | undefined> {
  if (resolved.projectToCheck && resolved.rel) {
    const { workingDir, origin } = resolved.projectToCheck;
    try {
      const stat = await fileBrowserApiFor(originDeviceId(origin)).stat({
        workdir: workingDir,
        relPath: resolved.rel,
        ...(origin.kind === 'ssh' ? { remoteHostId: origin.remoteHostId } : {}),
      });
      if (stat.type !== 'file') return undefined;
    } catch {
      return undefined;
    }
    if (!isCurrent()) return undefined;
  }
  const browser = await import('@/features/right-sidebar/lib/openInSidebarFileBrowser');
  if (!isCurrent()) return undefined;
  return resolved.rel
    ? browser.openFileInSidebarFileBrowser(resolved.target, resolved.rel)
    : resolved.localPath
      ? browser.openExternalFileInSidebarFileBrowser(resolved.target, resolved.localPath)
      : false;
}

export function FileSidebarAction({ filePath, name, localPath, onOpened }: {
  filePath: string;
  name: string;
  localPath: string;
  onOpened: () => void;
}) {
  const ctx = useChatSessionFile();
  const target = useSidebarTargetSessionId(ctx.disableFileSidebar ? undefined : ctx.sessionId);
  const resolved = resolveSidebarFileTarget({ target, ctx, filePath, name, localPath });
  if (!resolved) return null;

  const open = async (isCurrent: () => boolean) => (await openResolvedFileInSidebar(resolved, isCurrent)) ?? false;

  return <SidebarPreviewAction open={open} onOpened={onOpened} errorKey="chat.markdownRenderer.openInSidebarFileBrowserFailed" />;
}
