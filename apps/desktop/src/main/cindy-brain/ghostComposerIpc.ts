import type { IpcMainInvokeEvent } from 'electron';
import type { InstalledGhost } from '../../shared/ghost';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import {
  composerIconRef,
  createGhostComposerListHandlerCore,
  MAX_REMOTE_COMPOSER_CATALOG_BYTES,
} from './ghostComposerIpcCore';

export { composerIconRef, MAX_REMOTE_COMPOSER_CATALOG_BYTES };

export type GhostComposerHostRead = (workingDir?: unknown) => Promise<unknown>;

export function withGhostComposerHostRead(
  local: ReturnType<typeof createGhostComposerListHandler>,
  getHostRead?: () => GhostComposerHostRead | undefined,
) {
  return (event: IpcMainInvokeEvent, workingDir?: unknown, options?: unknown) => {
    const readHost = getDeviceLinkInvokeContext() ? undefined : getHostRead?.();
    if (!readHost) return local(event, workingDir, options);
    assertTrustedAppRendererEvent(event);
    return readHost(workingDir);
  };
}

/** Read-only projection for same-account controllers and trusted local UI. */
export function createGhostComposerListHandler(deps: {
  list: () => InstalledGhost[];
  disabledIds: (workingDir: string) => string[];
}) {
  const handler = createGhostComposerListHandlerCore({
    ...deps,
    assertTrustedLocalEvent: (event) => assertTrustedAppRendererEvent(event as IpcMainInvokeEvent),
  });
  return (event: IpcMainInvokeEvent, workingDir?: unknown, options?: unknown) =>
    handler(event, workingDir, options);
}
