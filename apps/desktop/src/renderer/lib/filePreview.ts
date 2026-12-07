import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { tryOpenLocalFileInPluginSidebar } from '@/features/right-sidebar/lib/openPluginFilePreview';
import type { SessionFileOrigin } from './sessionFileOrigin';

/**
 * Generation counter shared across non-host `shouldOpenTextLightboxForOrigin` callers
 * (GeneratedFilesCard, MarkdownRenderer, ToolCallCard, TurnChangesCard, UserAttachmentChip,
 * UserMessage). Bumping on every new file-open request, FilePreviewLightboxHost open/close,
 * or account switch prevents an older async plugin-opener resolution from opening a stale
 * plugin view or falling through to open a stale native TextLightbox after a newer click.
 */
let sharedFileOpenGen = 0;

subscribeDataOwnerGeneration(() => {
  sharedFileOpenGen += 1;
});

/** Invalidate any in-flight `shouldOpenTextLightboxForOrigin` plugin-opener lookup. */
export function cancelPendingSharedFileOpen(): void {
  sharedFileOpenGen += 1;
}

/** Legacy callers share one in-app entry; the viewer dispatches by actual file type.
 * No opening side effect here: non-text attachments must not silently leave Cindy.
 * Resource access and remote resolution remain in the viewer's existing host adapters.
 */
export async function shouldOpenTextLightbox(filePath: string): Promise<boolean> {
  return filePath.length > 0;
}

export async function shouldOpenTextLightboxForOrigin(
  ctx: {
    origin: SessionFileOrigin;
    workingDir: string;
    sessionId?: string;
    localConfirmed?: boolean;
    taskSidebarReachable?: boolean;
    disableFileSidebar?: boolean;
  },
  filePath: string,
  options?: { skipPluginOpener?: boolean },
): Promise<boolean> {
  const gen = ++sharedFileOpenGen;
  if (!(await shouldOpenTextLightbox(filePath))) return false;
  if (sharedFileOpenGen !== gen) return false;
  if (
    !options?.skipPluginOpener &&
    ctx.origin.kind === 'local' &&
    ctx.localConfirmed === true
  ) {
    const handled = await tryOpenLocalFileInPluginSidebar(
      {
        filePath,
        sessionId: ctx.sessionId,
        workingDir: ctx.workingDir,
        origin: ctx.origin,
        localConfirmed: ctx.localConfirmed,
        taskSidebarReachable: ctx.taskSidebarReachable !== false && !ctx.disableFileSidebar,
      },
      { isCancelled: () => sharedFileOpenGen !== gen },
    );
    if (sharedFileOpenGen !== gen || handled) return false;
  }
  return true;
}
