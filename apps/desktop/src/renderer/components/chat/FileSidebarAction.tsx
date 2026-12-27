import { attachmentPreviewKind } from '@cindy/maker-shared/attachment-preview';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { isDroppedFilePreviewSupported } from '@/features/right-sidebar/plugins/file-browser/dropExternalFile';
import { isSafetyDowngradedAttachment } from '@/lib/chatAttachmentSave';
import { basename } from '@/lib/utils';
import { isCindyPackageFilePath } from '../../../shared/cindyFile';
import { toWorkdirRel } from '../../../shared/workdirPath';
import { useChatSessionFile, type ChatSessionFileContextValue } from './ChatSessionFileContext';
import { SidebarPreviewAction } from './SidebarPreviewAction';

export function resolveSidebarFileTarget({
  target,
  ctx,
  filePath,
  name,
  localPath,
}: {
  target: string | undefined;
  ctx: Pick<ChatSessionFileContextValue, 'sessionId' | 'workingDir'>;
  filePath: string;
  name: string;
  localPath: string | null;
}): { target: string; rel: string | null; localPath: string | null } | null {
  if (!target || !ctx.workingDir || isCindyPackageFilePath(filePath)) return null;
  const rel = target === ctx.sessionId ? toWorkdirRel(ctx.workingDir, filePath) : null;
  if (isSafetyDowngradedAttachment({ name, path: filePath })) {
    // Project scripts can be viewed as text without opening an attachment or its cached copy.
    if (!rel || name !== basename(rel) || attachmentPreviewKind(rel) !== 'text') return null;
  }
  if (!rel && (!localPath || !isDroppedFilePreviewSupported(localPath))) return null;
  return { target, rel, localPath };
}

export async function openResolvedFileInSidebar(
  resolved: { target: string; rel: string | null; localPath: string | null },
  isCurrent: () => boolean,
): Promise<boolean | undefined> {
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

  const open = (isCurrent: () => boolean) => openResolvedFileInSidebar(resolved, isCurrent);

  return <SidebarPreviewAction open={open} onOpened={onOpened} errorKey="chat.markdownRenderer.openInSidebarFileBrowserFailed" />;
}
