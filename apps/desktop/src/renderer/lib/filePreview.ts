import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { tryOpenLocalFileInPluginSidebar } from '@/features/right-sidebar/lib/openPluginFilePreview';
import type { SessionFileOrigin } from './sessionFileOrigin';

let sharedFileOpenGen = 0;

subscribeDataOwnerGeneration(() => {
  sharedFileOpenGen += 1;
});

export function cancelPendingSharedFileOpen(): void {
  sharedFileOpenGen += 1;
}
export async function shouldOpenTextLightbox(filePath: string): Promise<boolean> {
  return filePath.length > 0;
}

export type SharedPluginFilePreviewVerdict = 'handled' | 'cancelled' | 'fallback';

export async function tryOpenSharedPluginFilePreview(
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
): Promise<SharedPluginFilePreviewVerdict> {
  const gen = ++sharedFileOpenGen;
  if (!(await shouldOpenTextLightbox(filePath))) return 'cancelled';
  if (sharedFileOpenGen !== gen) return 'cancelled';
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
    if (sharedFileOpenGen !== gen) return 'cancelled';
    if (handled) return 'handled';
  }
  return 'fallback';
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
  return (await tryOpenSharedPluginFilePreview(ctx, filePath, options)) === 'fallback';
}
