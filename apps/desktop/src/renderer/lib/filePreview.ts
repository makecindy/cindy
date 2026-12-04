import { tryOpenLocalFileInPluginSidebar } from '@/features/right-sidebar/lib/openPluginFilePreview';
import type { SessionFileOrigin } from './sessionFileOrigin';

/** Legacy callers share one in-app entry; the viewer dispatches by actual file type.
 * No opening side effect here: non-text attachments must not silently leave Cindy.
 * Resource access and remote resolution remain in the viewer's existing host adapters.
 */
export async function shouldOpenTextLightbox(filePath: string): Promise<boolean> {
  return filePath.length > 0;
}

export async function shouldOpenTextLightboxForOrigin(
  ctx: { origin: SessionFileOrigin; workingDir: string; sessionId?: string; localConfirmed?: boolean },
  filePath: string,
  options?: { skipPluginOpener?: boolean },
): Promise<boolean> {
  if (!(await shouldOpenTextLightbox(filePath))) return false;
  if (
    !options?.skipPluginOpener &&
    ctx.origin.kind === 'local' &&
    ctx.localConfirmed === true &&
    (await tryOpenLocalFileInPluginSidebar({
      filePath,
      sessionId: ctx.sessionId,
      workingDir: ctx.workingDir,
      origin: ctx.origin,
      localConfirmed: ctx.localConfirmed,
    }))
  ) {
    return false;
  }
  return true;
}
